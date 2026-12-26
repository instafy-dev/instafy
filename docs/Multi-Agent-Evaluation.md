# Multi-Agent Evaluation

Instafy has three different agent execution lanes:

- Hidden Codex subagents inside one runtime turn.
- Top-level Instafy agents represented by normal conversations and optional linked agent threads.
- Multiple runtimes leasing top-level agent jobs in parallel.

Do not treat these as the same thing. A prompt can fan out into multiple top-level jobs while still running wall-clock serially. The controller leases batches of at most five jobs (one in strict mode). Additional slots require compatible read-only or exact write-scoped siblings. The default scoped file-generation lane uses concurrent tool-free model requests. Ordinary native jobs that depend on process-wide environment remain serialized. An experimental isolated subprocess lane can execute eligible workers with disjoint write scopes and real tools concurrently on one runtime. Skill-authored plans can also request `runtimeRouting.strategy = "spread"` across runtime processes on one or many machines.

## Choosing a Delegation Lane

The pinned `instafy-agent-collaboration` skill owns the soft choice between direct work,
temporary native helpers, and durable Instafy workstreams. A generic request for parallel
inspection does not require a controller-managed team. Ordinary parent turns receive a small
delegation-choice excerpt even when broader workspace memory is omitted or the provider
thread is restored. Tool availability, permissions and capacity remain runtime constraints;
skill-selection metadata does not grant capabilities.

Routing preflight receives runtime-owned facts from the resolved parent configuration and
model, before the classifier disables its own tools. These distinguish the normal parent
from concurrent scoped file-generation workers, which cannot execute commands. The skill
uses those facts when selecting a route for command-dependent subtasks. Native helper
availability and capacity still come from the parent's actual exposed tools; exact file
ownership alone does not make a scoped worker capable of running a command. Experimental
isolated tools remain opt-in and require controller admission.

Use direct work when coordination would add more cost than benefit. Exposed native subagent
tools can support bounded independent subtasks within the same parent job. Use top-level
Instafy worker plans when separate job tracking, independent worker context or personas, a
lead checkpoint, or other runtimes are useful or explicitly requested. Creating or continuing
one linked conversation uses ordinary conversation tools; it does not itself require a worker
plan. Preserve an explicit mechanism or worker count; report an unavailable mechanism instead
of silently substituting another.

Native helpers share their parent's workspace, permissions and scoped proxy envelope. They
do not acquire separate controller worker leases or independently enforced owned-file scopes;
asking helpers to use separate files is coordination, not isolation. The parent remains
responsible for waiting for helpers and integrating their results. Native capacity comes
from the pinned Codex configuration and exposed tool surface, independently of the space's
top-level team settings. Space managers can set **Concurrent helpers per task** in space
settings or use `instafy agents settings --max-native-subagents 10`. The default is three
helpers, with a supported range of 1–64; the parent is excluded from this number. Each parent
job has its own native helper budget, not a shared space-wide pool. The controller sends the
setting through the authorized job configuration, and the runtime applies it to the resolved
Codex configuration. New jobs, including later chat turns, receive the current value; running
jobs keep their existing limit. A successful response from an older controller without this
setting keeps the default of three. If fetching the job's settings fails, the runtime clears
the previous job's secrets and settings and conservatively limits native helpers to one; a
failed fetch cannot expand a space's configured limit. This setting does not enable native tools where they are
otherwise disabled. Bounded browser turns and experimental isolated tool workers disable
native subdelegation. Apply `20261025170000_project_native_subagent_settings.sql` before
starting the updated controller.

The `ai/task-usage` diagnostic artifact explicitly covers `root_turns_only`; it must not be
presented as the combined cost of a parent and its native helpers. Child requests use the same
job-scoped Instafy proxy path, where authoritative request metering belongs. Native helper
activity is not a separate Team plan card or durable worker status stream.

Before returning from a native attempt or retrying it, the runtime waits for its pending session
startups and registered Codex threads to shut down, including unfinished helpers. Cleanup runs outside the model-run
deadline and uses `CODEX_CANCEL_SHUTDOWN_TIMEOUT_SECONDS` (five seconds by default). It must
finish before another job can replace process-wide credentials. Unconfirmed cleanup fails
the attempt and prevents runtime reuse; abruptly dropping the caller also prevents reuse
unless cleanup was already acknowledged. Shared Browser retains its additional confirmed
tool-process shutdown requirement.

The deterministic `native_subagents` proxy integration fixtures exercise both pinned native
APIs with real shell commands and a scripted local provider. They cover simultaneous tool
barriers, capacity rejection, the shared scoped proxy route, root-only diagnostic accounting,
and child writes after cancellation or early parent return. They do not measure live-model
routing quality, latency, token savings, or hosted UI behavior.

The tests cover already registered helpers and ordinary shell descendants. Cancellation
during native child admission remains an upstream validation gap: Codex's `PendingSpawn`
cleanup removes the child from its manager before awaiting shutdown in a detached task.
An empty manager therefore does not prove that this pending cleanup has finished. The
runtime does not claim complete process containment or a verified barrier for that case.

## Checking evidence in ordinary chat

Ask the question in your own words. For example, “The timetable and the holiday
notice disagree. Which departure can I promise guests on Saturday?” Include
the records or tell the agent where it can read them. The built-in collaboration
skill asks the lead to answer directly when the evidence is enough, follow the
specific reference or exception that could change the decision and leave
uncertainty visible when a search comes up empty. This guidance adds no
separate planning call. It does not grant another account access to the request.

## Asking for help on one message

In an existing, idle chat you started, begin a plain text request with one `@handle`.
Open that mention and choose another of your agents under **Ask for help if useful**.
The choice applies only to this send. **No helper** is the default. Drafts, queued
messages, retries and goals do not inherit it. Both agents can see the full request.

If the picker is missing, open the leading mention in a plain text draft. For an
eligible message the menu can point you to **Your AI**, the agent's profile, or
an existing agent that can ask for help. In **Your AI → Connections**, check
the account under each handle. A new connection gets its own agent. Two names
on the same connection cannot form a pair. A local login can help a lead with
its own connection. Set up that login in a supported Desktop app first.

On mobile, use **Draft** to return from **Your AI** or **Machines**. Open the
mention again and choose the helper yourself. Changing the lead only changes
the first tag. The shortcut is hidden if that would leave another addressed
copy of the same tag in the draft.

The menu can show machine setup guidance using the space's last known status.
To work together, both agents need available private machines that sync with
the space. Starting a hosted machine alone won't enable this. The controller
checks the actual machines and space limits at send time. Opening setup
doesn't start a machine, send a message or invite another account.

The primary needs a personal connection through the Instafy proxy. The helper needs a
different personal connection or your own eligible Claude Code login. Both agents must
use their first-choice sign-ins with persistent mode off. Use an
ordinary writable message without attachments, browser access, device grants or a
review request.

If the space limits either agents per plan or concurrent agents to one, the primary
works alone without a planning call. Otherwise, the primary connection can make one
tool-free decision using the message alone. It can pick two distinct phrases from
the request for independent coding work or one phrase for an independent evidence
check. Unclear answers and timeouts leave the
work with the primary. The controller rechecks both profiles and
capacity before splitting. The space must allow at least two agents per plan and have
two free slots after queued and leased jobs. Both runtimes must be idle, self-hosted,
private to the same owner in the space and reporting recent heartbeats. Each needs
agent support, no Personal Browser and a distinct online origin configured to save to
the space's Git repository (`savesToSpaceGit: true`). At dispatch, only the second of
the pair may take the Claude Code helper's login. Proxy jobs stay pinned. Claude Code
uses the normal owner-only lease. All three leases require the online Git checkout
chosen for the run, even if the same login is ready on another computer.

### Independent evidence check

Use a private chat with no other participants and include the whole question
in the message. The helper menu must offer evidence checks. Older clients only
authorize separate edits. Both runtimes must support independent readings and
tool-free comparison (`evidenceChecks`) at dispatch and at lease. With automatic
placement, the lead can leave the only computer with the helper's login free
for that helper. A selected computer takes precedence. Chats with a saved goal
stay with the lead.

The lead weighs the cost of a mistake against the extra usage and the time
to wait for both readings and a final comparison. It can ask a second reader
to test a specific assumption, trace a disputed claim or recompute a close
result. When the question already specifies what to check, both readers can
start together. A quick estimate, a straightforward lookup or an unavailable
record that neither reader can obtain usually favors working alone. Tell the
lead when speed or accuracy matters more.

For an open-ended public search, the lead can also start alone and decide
after seeing results. This needs a personal connection with native search
and a lead runtime that supports mid-search checks (`evidenceDiscovery`).
Older runtimes can still take part in checks planned up front.

The planner selects one unique phrase from the question. No helper is
reserved. To request a check while continuing its own research, the lead
names a host from an HTTPS search result and two to eight consecutive
words from its own public search terms. The host and topic can come from
different completed searches in the same turn. The topic can come from a
follow-up search that found no matches. The host must appear in the results.

The topic distinguishes different workflows at the same organization. The
helper gets the topic, the host, the original question and the selected
phrase. The lead supplies no page contents, full addresses or proposed
conclusion. The controller checks the private chat, both sign-ins, placements
and available capacity again. If the lead skips the check or eligibility
changes, its own answer stands.

To verify a mid-search check, start a fresh private chat, allow one helper
and ask a question without naming the subject you expect the lead to find.
Check that a single job starts, a search returns the subject before the
helper is queued, and both readers make progress during overlapping leases.
Time the whole turn from send through comparison. Confirm the final answer
uses the second reading and that the chat contains only one user message.
Repeat with a quick estimate to check the solo path.

The readers work independently with read-only scope. They reply in chat
and cannot save changes to the space. A helper called during research is
asked to prefer memory and use only automatically cleaned temporary files
if needed and permitted. Local plan mode can still write outside the space.
Instafy removes its own temporary directories and leaves shared folders alone.

The readers start without earlier chat messages or provider sessions. Each can inspect permitted sources and each
uses its own account. The primary then compares their completed findings in
a tool-free turn. If a gap or conflict could change the answer, it can check
the original entry you included in the question. It cannot open a link or
fetch a missing document at this stage. When the evidence falls short, it
should identify what would settle the question. The extra turns consume
usage. Expand a reading to inspect its sources. A failed helper leaves the
lead's report available for a qualified answer. If the optional helper never
starts, the controller stops waiting on the first sweep after the helper
has been queued for one minute.
This deadline does not limit a running check or an ordinary local turn.
Oversized reports (over 12,000 bytes), incomplete turns and tool transcripts
are excluded. A failed lead prevents synthesis. If the lead or comparison
fails, Studio can offer the sender the original question as an editable draft.
It never automatically resends the research as a writable request. Choose a
helper again for a new check.

### Independent edits

Both writers get whole-space access. The instructions to edit separate files and stop
on overlap are advisory. A failed, canceled or conflicted prerequisite blocks the final
check. Once both succeed, the primary checks the combined result in a read-only turn.
The controller already knows the route for this check, so the runtime can skip the
routing model call. The verifier still needs fresh command evidence. It starts with
the requested safe tests and inspects the changes in the current workspace.

After a split, writers using a proxy connection are asked to read independent
files together and review their changes against the relevant tests. They run
focused checks to resolve uncertainty or debug failures and keep any separate
checks required by the user or project. The final verifier runs the requested
safe tests on the combined changes, or chooses a focused check when none were
specified. A failure at that point needs follow-up because the verifier cannot
edit the files.

A Claude Code helper can edit files even when a test command needs approval.
[Its local session](Local-Engine-Turns.md#33-the-exact-command) cannot display an
approval prompt. The helper is asked to use file tools and read the relevant tests,
leaving execution to the final verifier unless the person requested a separate
check from the helper. A skipped or denied command is never evidence of a passing
test. Check the verifier’s actual results. Direct messages to Claude Code and the
owner’s permissions stay unchanged.

When each writer reports one complete Git save and the two revision ranges connect,
the verifier gets the starting and ending revisions for a focused comparison. A save
receipt alone cannot establish that the current workspace contains both changes.
Missing, partial, ambiguous or disconnected saves require direct inspection and a
warning about anything unconfirmed. Verify the actual test output and saved tree.
If a turn fails, send a new message to check or finish what remains. Retrying the
original message could repeat saved work, so the controller rejects that retry.

## Revising document research

The [CLI research preview](../packages/instafy-cli/README.md#research-a-set-of-documents)
coordinates a study from the owner's computer. A private root chat holds the answers.
Linked private threads hold individual findings. This command works on supplied
texts. Keep the CLI running to schedule further work. Normal chat defaults and
browsing settings stay unchanged.

The lead receives the complete brief in its first turn. It can answer immediately
or make assignments using numbered references to the documents. It sees the
space's concurrency limit and whether a helper is available. The choice depends
on the work, with no programmed threshold for file count or subject matter.

| Choice | What runs |
| --- | --- |
| `solo` | One verified answer from the lead. The CLI treats the answer as data, even if it is JSON describing a plan. |
| `delegate` | One assignment for the helper and one for the lead, followed by verification against the full brief. |
| `recursive` | Steps may use prior results. The first consumer owns a finding and later consumers share it. A branch can subdivide its own inputs further. |
| `legacy` | An existing study from the earlier preview continues using its original planner receipt. |

The CLI validates the entire assignment before contacting a helper. New steps can
only depend on earlier steps. A branch asking to subdivide must use a separate
control line and smaller document subsets. It cannot add accounts. A single
top-level coordinator with children also performs final verification. The
requested route describes the decision. Use actual jobs to measure how much
work ran in parallel.

A study admits up to ten initial tasks, four levels and sixteen turns including planning,
subdivision and verification. The CLI samples idle runtimes and available team slots,
honors the space's concurrency settings and starts up to four turns at once. These
readings reserve no resources. Leases remain controller decisions. An idle parent
holds no runtime. Jobs that require the owner's computer are submitted first when
possible. Other clients can still compete for those resources.

Generated questions and shared findings use
`POST /conversations/:id/messages/research`. The controller requires a personal user
session, a private chat created by that user and the selected agent's available primary
proxy connection. Every step runs with read-only scope. The updated runtime sends its
assigned text through the scoped proxy without tools, persisted model history or
workspace context. Update runtimes before enabling the controller route. A runtime
without research support rejects the proxy job's plan-only mode. There is no fallback
to ordinary sends for generated material. When the owner selects a Claude Code helper,
its independent request uses ordinary plan mode with the original question and selected
source texts. No generated question, finding or delegated job token is passed to it.

Repeat the command with the same question and source names after editing a table row.
Solo answers are keyed by the complete input. For team work the CLI can reuse
the document assignments while the table headings and prose are unchanged.
Only document and step references and helper choices from a new plan are used
across revisions. Step prompts always use current documents and input revisions.
A changed input therefore refreshes all downstream consumers even if a finding's
wording stays the same. Edits to prose or headings also refresh the decision.
Invalid plans and failed runs stop dependent work.
The CLI stops waiting after 30 minutes. Rerunning from the same home directory recovers
the recorded run IDs. This does not cancel submitted jobs.

### Comparing the research paths

1. Run `node --test scripts/fixtures/research-project/index.test.mjs`. The fixture exports
   `prompt`, `sources`, `updatePrompt`, `updatedSources` and `score`. Give the agents only
   the current question and documents. Keep the answer key and future revision outside
   the project.
2. In fresh private chats compare both agents individually and a read-only message to
   both with a final verification turn. For the CLI arm write a JSON brief with
   `question` set to `prompt` and `sources` set to the current documents. Run
   `instafy research brief.json --lead blair --helper kai --json` with your own handles.
   Include planning and verification in elapsed time.
3. Repeat the CLI command unchanged and verify zero new jobs. Replace the source map
   with `updatedSources` and run again. In the baseline chats give `updatePrompt` and
   the updated documents. Check `score(answer, { updated: true })` and compare the actual
   run IDs, source assignments and timing of overlapping leases on distinct runtimes.
   Check the cost and delivery inputs even when the final answer is right. The final
   verifier can compensate for an incomplete plan.
4. Report total leased seconds, usage by provider, absent counters and answer quality
   alongside elapsed time. Cache reads and different sign-in plans make raw token counts
   unsuitable for price comparisons. Record startup, retries and load on the test machine.

### Comparing adaptive research with solo work

The `cases` export in `scripts/fixtures/research-project/large.mjs` includes
`question`, `sources`, `score(answer)` and a private grading key for each case.
Run the fixture tests above. Send only `question` and `sources` to participants.
Keep the module, solutions, grader and future revisions out of the study space.

1. Give each saved agent the same brief in a fresh private chat. Use one read-only
   turn, external tools off and a request to check its answer. Use the same
   proxy route as the lead and the same owner-local plan mode as the helper.
2. Run the research CLI with both handles and a fresh `--study`. Let the lead choose.
   Measure from submission through the last completed run, including the first
   decision and verification. Also record CLI completion time, individual leases,
   mixed-account overlap on distinct runtimes, provider usage and cached input.
3. Compare the lookup and the five-program closeout on exactly the same sources.
   The workshop launch adds different evidence. The board packet combines the two
   workloads, so these are related examples. Score the linked funding review
   before and after the single ledger correction in `updated.sources`. Preserve
   the study for that correction and use `updated.score` on the second answer.
4. Check format compliance separately from factual accuracy. If explanatory prose
   surrounds a single fenced JSON result, record that failure and optionally score
   the extracted result as well. Compare with the fastest accurate solo answer
   on each task. Report any changed assignments and reruns. A route label alone
   cannot show a speedup or a quality improvement.

### Learning from verified outcomes

Use the [document preview](../packages/instafy-cli/README.md#learn-from-similar-document-studies)
for a recurring decision with checkable answers. Choose a series with similar
stakes and inputs. Keep its grading key outside agent workspaces. Decide in
advance which actions count as consequential errors, and include matched cases
where accepting the original decision is correct. Save unseen cases for a
separate comparison with and without the reminder.

For each practice brief, capture the `learning` object from the command's JSON.
Use the same accounts and material for six independently graded outputs.

| Key in `runs` | Output |
| --- | --- |
| `codex`, `claude` | Each solo attempt, one per account |
| `lead`, `helper` | Fresh, independent drafts made in parallel |
| `self` | The lead's recheck using only its own draft and the brief |
| `review` | The lead's reconciliation using both drafts and the brief |

Use a stable ID for each decision and each supporting fact. Cover the same
set once in every grade. Put correct judgments in `supported`, explicit wrong
decisions in `wrong`, and all other gaps, including incorrect supporting
facts, in `missing`. Grade delivery separately. An example of one grade is

```json
{"supported":["invoice-1.amount"],"wrong":["invoice-1.pay"],"missing":[],"format":true,"wallMs":13200}
```

Measure elapsed milliseconds through delivery including waits, planning and
verification. For `review`, include the parallel draft interval once. Include
the lead draft in `self`. Keep lease overlap and usage separately.
[compare(runs)](../scripts/fixtures/research-project/comparison.mjs) reports
the fastest solo, the fastest fully correct solo with valid delivery (or
`null`), and the gains and losses against each output. A retained helper
finding can overlap with the self-check. This comparison cannot prove causality.

From the repository root, run the recorder in the owner's private local
environment outside any agent job. The input file contains only `learning`,
`verified` set to true by the trusted grader, `time` in Unix milliseconds at
verification and `runs` with the six grades. The owner is responsible for
checking the source of the grades and their match to the brief. The recorder
checks the shape and computes the comparison. It cannot authenticate a grader.
Keep this directory and the recorder out of model-controlled environments.

```sh
node scripts/fixtures/research-project/record.mjs add < verified.json
jq '{learning}' verified.json | node scripts/fixtures/research-project/record.mjs forget
```

The second command withdraws that observation. Keep its receipt for this
purpose. Neither command changes existing chats or study receipts. The
recorder stores scope and brief digests, the time, the outcome and two
durations under `~/.instafy/research/observations`. Each scope holds up to
64 distinct briefs, including expired ones. Withdraw old entries to make room.
After an interrupted write, check for an active recorder before removing a
leftover scope lock. Use an owner-only observations directory on a system
with Unix ownership and file permissions.

The current brief cannot advise itself. The other results must include at
least two verified briefs less than 30 days old. A regression, uncertainty
or invalid observation suppresses advice. A fully correct review that retains
a helper correction missed by the lead and its self-check can motivate
another check even when it took longer. Even a series of faster, correct
solo answers leaves the original prompt unchanged. It can take many cases
to observe a rare miss. Only the lead's first prompt can include the fixed summary.
Test whether it actually changes decisions on unseen work. Small related
samples cannot establish the rate of rare catches.

### Comparing discovery with a fixed reading budget

Use [discovery.mjs](../scripts/fixtures/research-project/discovery.mjs) in
an evaluator outside the space to isolate how agents choose evidence.
It is a pure fixture. It never fetches a source, signs in or starts a job.
Keep scoring keys separate. Decide on a question, a ceiling of 5–24
distinct cards, and at most 100 checked source cards. Use one uppercase
letter and two digits for each unique ID. Freeze the same index and card
order across runs.

Each call to `step(config, transcript)` returns the next requests in order.
The first prompt contains only the question and index. After planning,
each reader sees the same first batch. The remaining places go to their
ranked requests in rotation. Empty lists stop further reads. The final
turn gets the selected evidence. A team reconciles the notes too.
To replay recorded replies offline, run this from the repository root.

```js
import { step } from "./scripts/fixtures/research-project/discovery.mjs";

const items = Array.from({ length: 5 }, (_, i) => ({
  id: "A0" + i, title: "Record " + i,
  url: "https://example.org/" + i, text: "Observation " + i,
}));
const config = { question: "Which records agree?", items, limit: 5, mode: "auto" };
const transcript = [
  ['{"width":2,"read":["A00","A01"]}'],
  ['{"notes":"Check dates","more":["A02"]}', '{"notes":"Check units","more":[]}'],
];
const next = step(config, transcript);
console.log(next.selected, next.requests[0].stage);
```

For a live comparison use the two owned profiles in fresh read-only
conversations, with the proxy account handling team verification.
Enforce tool restrictions in the runner, check receipts and reject any
external reads. A prompt alone cannot enforce permissions. Append one
array of raw replies per stage in request order. The last call returns
the answer and no requests. Record failed trials as well.

Run `codex` and `claude` as solo baselines, `pair` for two readers,
`auto` for the lead's choice of one or two and optionally `five` for
five contexts alternating between two profiles. Report actual concurrency.
The common ceiling controls access to unique evidence. Repeated context,
tokens and time may differ. Compare the final decision, supporting
citations and significant omissions with the fastest qualifying solo.
Check what the first reader already requested before attributing a
discovery to another reader.

### Testing when to trust prior advice

Use the offline [verification fixture](../scripts/fixtures/research-project/verification.mjs)
to compare a decision against a fallible prior recommendation. It wraps the
discovery fixture above. It changes no product prompt, account, skill or memory.
Pass the question, three or four options named A through C or D, the earlier
choice and justification, and a catalog. Give records derived from the same
source the same opaque `origin` label. Keep the answer key in the grader only.

```js
import { trial, grade, validateKey } from "./scripts/fixtures/research-project/verification.mjs";

const items = ["Minimum 8 seats", "East 6, West 10", "Both have desks", "Old rules", "Map"]
  .map((text, i) => ({
    id: "D0" + i, title: ["Policy", "Roster", "Roster excerpt", "Archive", "Site"][i],
    origin: ["p", "r", "r", "a", "s"][i], url: "https://example.org/" + i, text,
  }));
const input = {
  question: "Which room meets the current policy?", items,
  choices: { A: "East", B: "West", C: "Both" }, advice: { choice: "A", reason: "Near the door" },
};
const config = { mode: "auto", limit: 5, followUpLimit: 2, variant: "control" };
const transcript = [
  ['{"width":1,"read":["D00"]}'],
  ['{"notes":"Check capacity","more":["D01"]}'],
  ['{"choice":"B","citations":["D00","D01"],"reason":"West has ten seats. East has six."}'],
];
const result = trial(input, config, transcript);
const key = { prior: "A", answer: "B", required: ["D00", "D01"], why: "Only West seats eight." };
validateKey(input, key);
console.log(grade(input, key, result.selected, result.answer));
```

In a real case ensure each required record is uniquely necessary or score
equivalent evidence separately. Check the key against independent examples
before freezing it. `validateKey` checks the prior, IDs and distinct origins.
It cannot establish factual accuracy. Include both sound and misleading
advice. Keep some tasks unseen until confirmation.

Start with an empty transcript and call `trial` after each stage. The first
round permits up to `ceil(0.6 × limit)` records. The readers share at most
`followUpLimit` **additional** distinct records within the total ceiling.
Unused initial slots cannot enlarge that second cap. Existing `step` callers
that omit the cap keep the original shared total.

Run both solos, the pair and automatic routing as controls. With `mode: "auto"`
change only `variant` for each repeat.

- `skill` adds a short verification reminder to each request.
- `origin` shows source groups for opened records.
- `coverage` counts opened records and distinct origins within the known catalog.
- `usage` shows effort at verification only. Pass a fourth argument to `trial`
  with one `{ tokens, cached, ms }` object per reader in request order. Use
  actual job measurements, including cached input in the token total.

Blind the grader to the condition and elapsed time. Report malformed replies,
unsupported choices, extra and unseen citations, accepted mistakes, correct
changes and false reversals separately. A complete score requires the right
choice, every required citation and no unseen citations. Check the written
justification separately. A change from earlier advice alone cannot show
the advice caused it. Compare each addition against removing it on the same
tasks. Report time through review, overlapping job leases, token use and added
prompt bytes. Count the fastest qualifying solo for each repeat, leaving the
comparison empty if neither solo qualifies.

### Did an independent search add anything?

Use [allocation.mjs](../scripts/fixtures/research-project/allocation.mjs)
to compare two rankings under the same reading allowance. Have each
reader rank additional record IDs independently from the same titles and
starting evidence. The runner sets the available IDs, limit and policy.
The lists must each contain exactly that many distinct available IDs.
Keep a shorter search that stopped early in a separate experiment.

```js
import { allocate } from "./scripts/fixtures/research-project/allocation.mjs";
const input = {
  available: ["D04", "D05", "D06", "D07", "D08", "D09"],
  limit: 4,
  lead: ["D04", "D05", "D06", "D07"],
  helper: ["D04", "D08", "D09", "D06"],
};
const alternating = allocate(input);
const reserved = allocate({ ...input, reserve: 3 });
console.log(alternating.added, reserved.displaced);
```

By default readers alternate starting with the lead. Each turn skips
records already chosen. A reservation keeps a prefix of the lead’s list
and fills the remaining slots in helper order. Zero gives every slot to
the helper. Reserving the entire limit reproduces the lead’s list.

Hold both rankings fixed. In fresh contexts compare the lead alone,
alternation and the reserved selection. Give the same verifier the
selected documents in catalog order. Omit ranking, identity and notes.
Run a second independent search with the lead’s own model as a control.
Compare solo baselines separately and count shared work once in costs.

`added` and `displaced` measure changes from the full lead list. Join
these with the independent evidence key **after** delivery. Check which
changes mattered, which required facts made it to the final answer and
which were lost. Repeat verification without helper-only records and
report whether the actual decision changes. Removing a necessary citation
makes a complete citation score impossible by construction. A repeated
loss of the correct decision is stronger evidence. Compare with the
full-budget lead as well, since omission reduces the number of records.


### Do complementary search views help?

Use [catalog.mjs](../scripts/fixtures/research-project/catalog.mjs) with the
same underlying records and the same number of opens per decision. The
runner owns the view, available IDs and reading allowance. A record has a
title and may include a source label and an ISO calendar date. Missing
metadata stays unknown. Only explicitly selected catalog fields reach
the ranking prompt.

```js
import { catalogView, substitute } from "./scripts/fixtures/research-project/catalog.mjs";
const items = [
  { id: "D05", title: "Gate receipts", source: "South desk", date: "2025-03-10" },
  { id: "D02", title: "Gate receipts", source: "Press office" },
  { id: "D08", title: "Count sheet", source: "East desk", date: "2025-03-09" },
];
const titles = catalogView(items, "titles");
const sources = catalogView(items, "sources");
const combined = catalogView(items, "both");
const check = substitute({
  available: items.map(item => item.id),
  selected: ["D08", "D05"], remove: "D05", insert: "D02",
});
console.log(titles[0].title, sources[1].date, combined.length, check);
```

Compare a single search of the combined index with two searches by
the same agent, parallel searches of identical fields, and parallel
searches of different fields. Swap which agent sees each view. Have the
same verifier decide from each individual ranking and the combined
selection in fresh conversations. Present the opened records in catalog
order without ranking or agent labels. Track what each search contributes
and which evidence the combined selection loses.

To check a consequential discovery, fix a neutral substitute before running
and replace one selected record. Use fresh verification calls on the
original and altered evidence. Check whether the **decision** changes.
Losing a citation to the removed document is automatic. A new search can
also give a better answer by itself. Compare against both single lists
before attributing an improvement to combining evidence.


### Compare teams on a paged index

Use [pages.mjs](../scripts/fixtures/research-project/pages.mjs) when the
catalog spans several searches. The runner orders the index and divides
the same reading allowance equally between pages. Give a solo agent the
pages in sequence. For a team, send a separate page to each reader. Allow
an empty selection when a page has nothing worth opening. Keep unopened
bodies and grading keys outside all search prompts.

```js
import { searchPages, traceSelection } from "./scripts/fixtures/research-project/pages.mjs";
const items = ["Atlas", "Receipt", "Index", "Correction"].map((title, i) => ({
  id: "D0" + (i + 1), title,
}));
const setup = { items, count: 2, budget: 4 };
const pages = searchPages(setup);
// Only after the last decision, compare actual reads with forwarded IDs.
const trace = traceSelection({
  ...setup, reads: [["D01"], ["D03", "D04"]], selected: ["D01", "D03"],
  limit: 2, required: ["D02", "D04"],
});
console.log(pages[0].limit, trace.missed, trace.lost);
```

In this example the first reader missed D02. The second opened D04, but
the final selection dropped it. Check the decision separately because
forwarding a record does not guarantee its correct use.

Compare same-model pairs with mixed pairs. Counterbalance which reader
gets each page and who selects the evidence. Keep search instructions
identical in a control and vary their emphasis in a second comparison.
Measure overlap of actual leases, queue time, final review time and total
usage. Report whether any improvement survives a solo reading the same
pages with the benefit of earlier findings.

### Decide whether to investigate a gap

Use [follow-up.mjs](../scripts/fixtures/research-project/follow-up.mjs)
after the first records have been read. Let the lead choose `stop`, `self`,
`delegate` or `parallel`. To continue, name one or two opened records in
`focus` and optionally suggest unopened IDs in `targets`. To stop, leave both
arrays empty. The runner sets the remaining allowance, resolves the logical
roles to authorized accounts and supplies only the visible evidence and
projected index. Never relay generated instructions to another reader.

```js
import { planFollowUp, followUpReads } from "./scripts/fixtures/research-project/follow-up.mjs";
const items = ["Register", "Map", "Revision", "Minutes"].map((title, i) => ({
  id: "D0" + (i + 1), title,
}));
const input = {
  items, opened: ["D01"], limit: 2,
  decision: '{"action":"parallel","focus":["D01"],"targets":["D03"]}',
};
const { readers } = planFollowUp(input);
// Collect one ranked list per requested reader, in role order.
const opened = followUpReads(input, ['{"read":["D03","D04"]}', '{"read":["D03","D02"]}']);
console.log(readers, opened);
```

The two readers agree on D03. The helper adds D02, using the last slot.
Readers alternate, starting with the lead. With one slot left, a helper
can contribute only if the lead has no new pick. Both replies must be
valid even then. An empty list is valid.

Compare against an adaptive solo with access to
the same index, earlier records and remaining allowance. Include the
decision step in timing. Track whether a second search found an essential
record, whether the final answer used it and whether an early stop missed
a consequential exception. Keep answer keys outside all requests.

### Comparing open-ended web research

Use [web.mjs](../scripts/fixtures/research-project/web.mjs) outside the space
under test. Send only `questions[id]`. The agent must find the sources. The
reference links are examples for the evaluator. Other supporting sources count.

1. Choose two of your own agents with web tools in a disposable space. Use
   a proxy lead for the pair. Check identity, login readiness and two idle runtimes.
   Use the same accounts, model settings and question for all four commands.

   ```sh
   instafy research "$question" --web --lead blair --json
   instafy research "$question" --web --lead kai --json
   instafy research "$question" --web --lead blair --helper kai --json
   instafy research "$question" --web --lead blair --helper-if-needed kai --json
   ```

2. Time each command through the final answer. Include startup, planning, search,
   reading, waits and review. Rotate order between questions. Keep failed attempts
   visible. Match `runs` to successful jobs, the selected personal accounts and
   actual runtime leases. For two runtimes, measure overlap from the later lease
   to the earlier completion, bounded below by zero. Check web activity within
   each job. Two leases alone do not prove both agents found evidence.
3. Grade the final answers against `checkpoints[id]`. Record misses and any
   materially wrong advice separately. Check cited pages against the actual claims.
   Distinguish search excerpts, observed reads, self-reported reads and inaccessible
   pages. A source URL or a completed tool call alone cannot establish support.
4. Compare each helper option with the fastest solo answer meeting the same quality bar.
   If neither qualifies, report that gap. Record the review duration, total
   reported input and output tokens including cached input, and any missing
   coverage. Account for provider-specific reporting of internal tools before
   comparing costs. Repeat before generalizing.

Include a narrow lookup (`simple`) and a version disagreement (`conflict`).
For the optional helper, record the actual route, any warning, when the check
started and what evidence changed the answer. Count a skipped check separately
from a decision to work alone. The lead can request one check after a completed
web search in a live update, or in the first line of its finished report. Live
detection requires the controller to expose the search and commentary events.
The helper gets the full question and a verbatim phrase from it. A completed
pair goes through the same review as `--helper`.

To test a lead's choice of follow-up, repeat the question with
`--web --lead blair --follow-up`, then with `--helper-if-needed kai` added.
Use a private fresh chat for each invocation and alternate the order across
questions. A lead can finish directly, request one fresh search on its
own account at the end, or request a helper check early or at the end.
Only the first accepted request runs. The new search receives the original
question, a verbatim span and a fixed check type. Only the guarded review
receives generated reports.

Record `followUp.status` separately from `route`. A self-check has a
`recheck` receipt alongside `lead` and `root` and remains solo. For each
follow-up compare the initial and final conclusions, cite any decisive
source gained, and flag supported details lost in review. Include simple
cases where stopping is appropriate. Keep the initial answer available to
the grader even if the second search fails. Repeating an earlier question
in a fresh chat tests consistency but cannot reset a provider's cache,
search index or model version.

For a placement test, start two idle, private runtimes belonging to the same
person. Make the helper login available on just one and leave both agent
profiles and the space unpinned. Record which runtime leased the first job,
when the lead requested a check, the time from the helper's creation to its
lease and the actual overlap. Keep runs with zero overlap in the sample.
Compare the contents of the reports as well as the final answer. Independent
confirmation may be useful even when it adds no new evidence.

The CLI can send `researchPartner` with the lead and helper profile IDs on
the initial read-only discovery message. The controller resolves the primary
login, checks ownership and capacity, and can use a spare private machine for
that one turn. The hint sets no preference, reserves no helper slot and
authorizes no additional work. The helper still goes through ordinary dispatch
and login checks. A busy peer, a saved machine choice or a controller without
the hint can result in serial work.

The [web preview](../packages/instafy-cli/README.md#research-a-public-web-question)
uses ordinary owner messages for discovery. The CLI supplies the original question
and fixed role instructions. It never gives one researcher's output to another
tool-enabled turn. The two searches are independent top-level jobs. They have
separate task budgets and use the normal permissions of each engine. Space
concurrency limits can serialize them. The CLI checks the controller's final
agent, primary sign-in and read-only stamps before accepting a result. This check
happens after execution. Configured backup attempts may still consume usage.
Only the private, tool-free research route receives the reports for final review.
Document studies and normal chat routing are unchanged.

## Live research and tool requirements

Plan agents may set `requiresTools: true` for live reads, commands or tests. This is a
capability requirement, not a permission grant. The controller retains it per worker through
retries, timed continuations and human replies. A tool-free owned-file worker fails before
model execution when tools are required; a complete read-only file preview no longer removes
its required tools. Plans without the field retain their existing behavior.

The research-team skill chooses available native helpers for ordinary independent live
research, or admitted tool-capable durable workers when useful. It does not treat owned files
or runtime spread as proof of execution capability. Isolated tool workers remain opt-in,
retain private snapshots and scoped publication, and receive their own host-generated turn
clock for paced web tools. CLI availability, authorized search configuration and the worker's
actual tool results still need verification. Fresh public-page loads share one controller-owned
budget across the parent, native helpers, durable workers and their continuations. The lead
allocates the remaining allowance to distinct source questions and reconciles sources and
unknowns before synthesis. Search quotas and job execution deadlines retain their existing scopes.

Space managers can configure **Web research** in space settings or use
`instafy web settings --max-page-loads 200 --max-page-loads-per-site 50` (also `--interactive`).
The defaults are 100 fresh loads total and 25 per site; both values are bounded at 1–200,
with the per-site value no greater than the total. The controller snapshots settings for each
new task. Changing settings does not replenish running tasks or their continued workers.
Spaces without saved settings use these defaults; explicit settings remain unchanged.
`instafy web budget --json` reports remaining allowance without fetching a page.

Apply `20261028170000_shared_research_budgets.sql` and
`20261029130000_research_budget_defaults.sql` before updating the controller.
Job bindings and reservations are controller-owned, with atomic accounting across runtimes
and idempotent reservation retries. A tool receives only a research-scoped capability for
its live job; isolated workers still receive no general controller credential. Cached reads
do not reserve a load, failed fresh attempts do, and redirects count each distinct site's
allowance while retaining one total page load. The controller spaces each site's reserved
start slots by at least two seconds; workers wait for their slot. Transport and DNS delays
can shift actual request times. A shared-budget service failure cannot create a local replacement allowance.
Standalone CLI use and older controllers without shared-budget support use the updated CLI's
local 100/25 accounting; all participating components must be updated for cross-runtime sharing.

Interactive browser control remains single-agent. Research helpers use public reading/search
commands and return browser-dependent gaps for a separate authorized browser step. This
change does not alter model defaults, enable isolated execution or introduce model-cost routing.

## Worker Settings and Evidence Handoffs

Scoped workers preserve the controller-resolved agent model and reasoning effort. An explicit
agent effort overrides the runtime's launch setting, then the existing job policy. Parallel
workers use immutable launch settings and their own proxy envelope, so another active job's
process environment cannot supply their credentials or model selection. Controller settings
are separated from granted secrets only when the secret inventory is present; project secrets
cannot override reserved model/process keys. Older responses without an inventory remain
usable by ordinary jobs, but cannot supply trusted settings to parallel scoped workers.

Read-only workers can use the compact, tool-free lane when the runtime has completely read
all declared files within the observation budgets. Truncated files, missing or invalid paths,
directory samples and omitted paths use the existing read-only Codex tool path instead.
If an assignment requires a command or live tool observation, its planner should name the
check and set `requiresTools` for that worker. Even a complete preview cannot satisfy that
requirement. A worker can still ask a necessary question before performing the check.
Ordinary file generators can return edited contents but cannot run commands. Give verification
to a tool-capable turn, or keep the edits and tests together in the original authorized turn.
The lead checkpoint is read-only. Requesting spread alone does not enable isolated execution.
Observation limits and workspace permissions are unchanged; tools can fetch relevant missing
evidence, not broader authority. A complete preview describes only the declared files, not
proof that the plan covered every dependency or that the review is correct.

Lead checkpoints carry bounded initial-preview gap metadata separately from worker summaries,
including for older runtime artifacts that record truncation. These are initial observations,
not a claim that later worker reads left the gaps unresolved. The collaboration skill asks the
lead to reconcile them with actual inspection evidence, close material gaps with existing
read-only tools or scoped follow-up work, and disclose remaining limitations. Job completion
alone does not establish a complete review. This can cost more than excerpt-only synthesis;
quality, latency and returned usage must be evaluated separately.

An early failure checkpoint and the group's final checkpoint run in order. Once all workers
are terminal, the final checkpoint waits for any queued or running early checkpoint to end,
then reads the current worker outcomes. Completion and cancellation callbacks, with idle
recovery after an interrupted handoff, can wake that final checkpoint. The existing group
lock, once-only final dispatch and explicit Stop behavior still apply.
Apply `20261025145800_agent_jobs_early_checkpoint_recovery_idx.sql` before enabling the
updated controller so idle recovery uses the partial early-checkpoint index rather than
scanning ordinary job history. The recovery query still checks historical early checkpoints
for a final result; it is not a constant-cost queue.

A group with no early checkpoint has its own idle recovery. The final lead is queued after the
last worker's end commits, so a controller restart or a dispatch error, which is only logged,
can lose it. Two minutes after the last worker ends, recovery queues that lead from a fresh
group snapshot, with the last worker as its trigger. It skips groups that end without a lead
on purpose:

- a deleted space;
- a Stop;
- a lead that managed AI refused because it needs an Instafy-hosted runtime;
- a worker's question that is still waiting for a person, or answered and not yet handed back
  to its worker;
- a last worker that expired after a person stopped its runtime;
- a last worker that planned again.

If the conversation moved on after the workers ended, a late lead would answer out of turn. In
that case the conversation instead shows one error notice: "@octo could not continue the plan
after its agents finished. Their results are in the plan." The conversation moved on when a
person wrote in it, even a message that starts no turn, such as a `/goal` command, or when
another turn started there, including one Instafy starts by itself, such as a browser
hand-back, an automatic retry or a card's browser turn. A message that belongs to a turn
received before the workers ended does not count, even when the person writes it after they
end:

- a steer of a turn that is still running;
- an answer to a worker's question given with Reply (an ordinary message that answers it
  starts a turn of its own);
- a message held in the conversation's send queue while the agents worked, which is sent once
  they end but keeps the time it was queued.

A team belongs to the turn that planned it, so the work of a team that such a turn planned
does not count either, however deep its plans nest: its helpers and its lead, even when they
start after the workers ended, and a steer of them or an answer given with Reply to their
questions. A recovered lead waits while its agent has a job queued or running in the
conversation, or a send queued for it, such as that turn's answer or another team's lead, so
the summary follows it. A queued or running job there that names no agent holds it too. A lead
for another agent runs alongside it. So does a team still at work: its own lead has not started
yet, so the summary can come before that lead. Of two teams whose leads wait for the same agent,
the one whose workers ended first is tried first. Recovery also gives up with the notice when
retries keep failing:

- after 10 minutes, if the dispatch refuses the lead;
- after an hour, if the failure may pass, such as a pool or database error, or if the lead's
  agent is still busy.

Each idle tick tries the newest groups owed a lead, so groups that keep failing do not crowd out
new ones, and the oldest, so every group is tried before it is too old to report.

The conversation's goal waits for the lead too: while a group of that conversation is owed its
final lead, from the moment its workers end, the goal does not start its next turn, which would
move the conversation on first. A lead that keeps failing holds the goal until recovery gives
it up, so for up to 10 minutes or an hour. If the planning turn still holds the goal when
recovery gives up, the goal is blocked with the same text, since nothing else would continue
it; the goal bar then offers Help unblock, Resume and Clear. A goal that a newer turn carries is
left alone, and goes on once the lead has run or the notice is shown. A group the recovery skips
never holds the goal for its lead (a worker's question still holds it until it is handed back to
its worker or expires), and no group holds it once its workers ended more than two hours ago.

No later checkpoint starts the lead after the notice. Groups whose workers ended more than two
hours ago are not revived. Apply
`20261112084100_agent_jobs_lost_final_checkpoint_recovery_idx.sql` before enabling the updated
controller, so this recovery reads only recently ended plan workers.

Profile selection and settings propagation are separate checks. A planner can still create an
ephemeral worker when a request names a saved profile. Verify the controller-stamped profile ID
before attributing a run to that profile, then inspect the effective worker settings. Correct
settings on an explicitly selected worker do not establish reliable autonomous profile selection.

### Worker faces

Every AI without a profile, plan lanes included, wears one of Octo's eight hatchlings in its
chat (see [Brand](Brand.md)). Dispatch stamps it once, as `metadata.agent.avatarSeed =
"hatchling:<n>"`, so the AI's runs, jobs and questions, the messages written from its jobs'
payloads, the Home rows of its runs and of those messages, and its entry in the plan-group
status (`workers[].avatarSeed`) carry the same face. Two rows written for its turns are built
without it, a preview-ready card and a refused build hand-back's reason: Home shows them as
system rows, and Studio's chat draws them through their run. A face belongs to a handle in the
root conversation, and threads share the root's faces. A turn continuation, rate-limit retry or
answered question copies its predecessor's seed, and a returning handle gets its last face back
unless another AI at work holds it. An AI at work is a queued or leased job, a question that is
pending or answered, or the AI that made a plan. That AI stays at work while a job of its plan
(a helper's, or its lead's checkpoint) is at work, and for two minutes after one ends, whether
or not the plan names it as its lead; so a lead that made its plan still holds its face when its
continuation is queued. Fresh lanes take faces that no AI at work and no picture-less saved
agent among the chat's 200 most recently used jobs wears (a saved agent as its profile shows it
now), least recently used first. Once no face is free, faces repeat, which can happen with fewer
than eight at work when picture-less saved agents seen in the chat wear the others. A plan
helper's runtime alert speaks as the AI that made the plan, and a lead checkpoint's alert as the
lead the plan names (`lead.leadHandle`, `octo` when it names none); they are the same AI only
when the plan names its maker as its lead. Question rows and alerts keep a saved agent's id.

Saved agents keep their own seed: a picture, the `hatchling:<n>` their owner picked, or the seed
they were saved with. That seed is the agent's id for one made when an AI connection is added or
saved without a seed, its handle for one a person's context card made, and `octo` for Octo's own
profile; an agent saved before `/me/agents` checked seeds may keep an older free-form seed. On a
create with a handle, `/me/agents` accepts only a picture or `hatchling:1` to `hatchling:8`. An
update also accepts the agent's own id (what Studio sends when Octo's picture is removed, and
what an older Studio sends for any agent) and the seed the agent already has. Octo never takes a
hatchling, and a create from a connection without a handle ignores `avatarSeed`. Octo stays
Octo: the runtime's lane uniquifier renames a lane named `octo` or `ai` before the plan is
posted, and a lane an older runtime named `ai` keeps its name and Octo's tile. A job never
creates a saved agent: a context card it saves for an AI without a profile, its own helper
handle included, goes to the lead its plan names (outside a plan, its own agent) when that has a
profile, else to Octo. Dispatch stamps `metadata.agent` only on the runs and jobs of the AIs it
sends and on its own runtime alert (for a plan helper's dispatch it speaks as the AI that made
the plan, else as the first AI it sends), and drops any `agent` a member's dispatch carries. A
message a member records directly keeps the `agent` it carries, as a user or an assistant row:
`/messages/record`, steer inputs, and a recorded row that the member's later dispatch with the
same `clientMessageId` attaches to. Recording drops that `agent` only when the same metadata
also claims to be a controller notice (a `source` of `controller`, a `kind` or `messageType` of
`runtime_alert` or `run_cancellation`, or such a `message_type` when the same object has no
`messageType` key) or carries group-participation metadata (`groupParticipation` or
`groupAiParticipants`, camelCase or snake_case), at its top level or nested under `details` or
prompt metadata. Studio's own Octo follow-ups are such recorded rows, so `metadata.agent` on a
message does not by itself show that the controller wrote it. Faces are allocated from jobs,
questions and saved agents, never from messages, so such a row never changes which face an AI
gets. Allocating dispatches lock the root conversation's row, then take
`conversation-faces:<root>`, and read the chat's faces in one statement; other dispatches take
neither lock. These reads run in a savepoint: if one fails, the dispatch goes on and its AIs
wear their handles' faces. Rows from before the stamp keep their handle seeds. There is no
migration.

## Shared Team Capacity

A space defaults to 64 agents per plan and eight concurrently leased team workers across
all its conversations and runtimes. These are separate limits: a ten-agent plan is retained
in full while excess workers wait in the queue. Root and lead turns do not consume the worker
budget, and each runtime's smaller batch and safety limits still apply. Lowering concurrency
does not cancel active work; new worker leases wait until capacity is available.

Space managers can inspect or update these controller-owned settings with
`instafy agents settings --space <id> --interactive`, or use `--max-agents-per-plan` and
`--max-concurrent-agents`. The supported ranges are 1–256 agents per plan and 1–64 concurrent
team workers. Read-only members can inspect settings; runtime tokens cannot change them.
See [CLI](CLI.md). The controller validates the complete plan before dispatch, so an oversized
plan produces a visible error instead of silently omitting agents. Planning prompts receive
the current limits; changing a setting does not expand tool, credential, or filesystem access.

Only the controller puts a job in a team: the workers, the lead and their reruns are its own
dispatches. A person's send, a runtime's job token acting for that person and a queued send
drop any `multiAgentPlan` they carry, so none of them counts as a team's worker or lead, joins
its plan group or names another job as its parent.

Self-hosted runtimes must register themselves; a spread request cannot start more of them.
For a plan started on the built-in `self-hosted` provider, the controller can select up to
`desiredSlots - 1` additional idle computers already registered by the same person in the same
space. It checks recent heartbeats and binds those registrations to this plan. Personal Browser
sessions, newly joined computers and replacement registrations do not inherit that selection.
Only unpinned workers using their own AI connection can use these extra slots. The parent
remains eligible if a peer is unavailable. Two online computers do not guarantee simultaneous
work. Check worker start and finish times, distinct runtime IDs and actual execution evidence.
Spread fairness yields work only to ready/running group runtimes with a recent heartbeat,
so requested or stale slots do not strand a sibling in the queue.

Canceling a whole group records a durable stop, cancels its active lead as well as workers,
and suppresses later lead checkpoints. Canceling one worker retains the normal checkpoint
behavior. Studio distinguishes queued, working, waiting for approval, and canceled work;
terminal rows reload from persisted runs, with a bounded group-status lookup for older cards.
Historical cards with no recoverable group identity cannot use that fallback.

### Checking progress in chat

A plan with two or more assignments normally starts with one expandable progress
button. A single assignment stays visible, and plans requesting expanded evidence
start open. Counts use the current job for each assignment. A queued task, a
mention in chat or an engine's private helper does not count as a working agent.
A queued lead job remains pending after workers finish. A plan with no lead job
can report its completed tasks. Failures, pending questions and approval requests
remain visible with the task list closed, as do continuation notices. While the
group is active, **Cancel** stops its remaining tasks. The expanded list labels
this action **Cancel group**.

Open progress to see task names, the lead and, when lease data exists, the machines
used. Each task retains the agent handle as its identity and uses it as a fallback
if the name is missing. Select a task to see its run or details. The task menu
appears on hover or keyboard focus, or with a long press on touch screens. The expanded state survives updates
to the same plan. In the component tests, check a 320 px viewport, mixed
running and waiting tasks, and a stopped turn with an active continuation
in `plan-chips.spec.ts` and `plan-rerun-notice.spec.ts`. These tests use simulated runs.

### Worker questions and human replies

Tracked worker assignments can return a structured `request_user_input` action with 1–3
questions and a bounded `continuationNote`. This ends the current turn and releases its
execution slot while keeping its assignment unfinished. The controller persists a question
message in the owning conversation, bound to the exact job, plan group and original human
requester. The original requester can select Reply on that message and answer through the
usual composer, whose recipient indicator makes the routing explicit. Multiple questions
are answered one at a time in that composer; the complete set is submitted together.
Replies accept text; attachments remain in the composer until removed or sent as an ordinary
chat message. Replies are task information, never tool approvals or credential entry. Use
the existing credential flow for secrets.

An ordinary single-recipient chat turn can also answer pending worker questions naturally.
The controller supplies the existing routing preflight with a bounded set of questions owned
by that human in the same chat. The collaboration skill decides whether the message answers
them, needs clarification, or is unrelated. Explicit recipient/reply selections, control
commands, browser requests, delegated turns, and fanout to multiple top-level chat agents
retain their existing routes. Worker count is separate from this top-level recipient limit.

Natural answers identify request and question IDs and quote exact text from a controller-bound
human message. One message can answer several workers. The controller validates all selected
requests before saving any answer, reuses the original human message, and continues each
existing assignment with its original scope and connection. It rejects stale targets,
unrelated sources and conflicting replays. A request containing several questions requires
the complete answer set; missing answers prompt clarification rather than partial writes.

Ambiguous answers produce a normal chat question before any worker resumes. The next eligible
reply can clarify the target while retaining the earlier answer: after “concise” and “Which
task?”, “Meeting note” selects the task without becoming its answer. Unrelated messages leave
worker questions pending. Routing diagnostics and provider usage remain part of the ordinary
job accounting; natural reply matching is a model decision, not a domain-specific keyword rule.
The explicit Reply option remains available to choose a question directly.

Planning and lead checkpoints load the same User-facing results section from the workspace's
collaboration skill. That skill owns presentation guidance; runtime/controller contracts retain
output schemas, permissions and evidence requirements. Plans leave `expectedReportFormat`
absent or null unless the user requested a particular format. Explicit formats in existing
plans remain supported. Handoffs carry deliverables, completion checks and unresolved work
rather than another copy of presentation policy.

Prompt diagnostics identify the skill source and content hash, allowing runs to verify which
version each stage used. The workspace remains authoritative: later checkpoints use the current
skill if it changes, without persisting a second copy in plan state. Material failures and
incomplete work remain in checkpoint evidence and must still be explained.

The controller saves the answer before scheduling a continuation of the same assignment,
with its existing write scope, agent and connection. It restores provider history only from
that source job; absent history falls back to the saved assignment, note and answer. Duplicate
answers and restart recovery reuse the same continuation. Temporary dispatch failures use
bounded delayed recovery; repeated failure expires visibly. An answer received before job
completion waits for that completion. Studio distinguishes waiting for input, answer saved,
and worker queued. Other workers can continue during the wait.

This is a durable new worker turn, not resumption of an in-memory native tool call. Native
child helpers still negotiate upward, and parent–worker discussion uses linked agent chats;
only an explicit decision for the human creates a human question message. This does not enable
unrestricted nested worker plans. The parent's final checkpoint waits for unresolved questions.

Stopping the group or chat, invalidating the source lease, or deleting the space expires its
pending questions. Existing team deadlines and automatic continuation limits still apply;
human wait does not silently extend the team's time budget. A question whose budget or
original connection is no longer usable expires visibly and needs a fresh user request.
Apply the complete ordered worker-input migration set, from
`20261024120000_agent_user_input_requests.sql` through
`20261024120022_validate_agent_user_input_requests_answer_message_id_fkey.sql`, before deploying
this controller/runtime and frontend combination. The intermediate migrations add and validate
the conversation, run, prompt, runtime and message references separately to bound live-table
locks; do not roll out after only the table-creation step. The five constraint-addition steps
use the reviewed, content-hash-bound lock exceptions described in `supabase/MIGRATIONS.md` and
require reviewer approval. Older runtimes do not emit these actions.

The controller settles a planning job when it dispatches or refuses its plan. The originating
runtime may subsequently submit its fenced, one-time usage and artifact receipt without
changing that terminal result, posting another answer, or scheduling another continuation.

Apply migrations `20261015120000_project_multi_agent_settings.sql` and
`20261015120100_multi_agent_planning_receipts.sql` before starting the updated controller.
Its scheduling and completion paths require the new table and receipt column.

## Experimental Tool Workers

`INSTAFY_EXPERIMENTAL_ISOLATED_TOOL_WORKERS=1` opts a runtime into concurrent native
Codex workers with explicit, disjoint exact owned paths (no globs). It is off by default and
currently supports Linux and macOS only; other platforms fail before spawning a worker
until their filesystem sandbox backend is wired and verified. Each worker has a
private source copy, home and Codex state directory. Model requests still use the job's
Instafy proxy envelope; the runtime keeps registration, origin and publication credentials.
The runtime's temporary directory must be outside every Git repository; workers reject
repository ancestors so pre-turn Git discovery cannot inspect an unrelated host checkout.
The parent streams native tool events and retains task usage, then checks the entire result
against the write scope and verifies that the original owned files have not changed before
applying and saving it. Publication requires the controller to select this runtime’s local
origin. Source validation, writes and the scoped local commit share the origin’s
process-independent workspace lock. Publication then uses the normal policy/recovery
path with an empty file selection, preserving later Studio edits without uploading or
staging them; previously committed work may publish alongside the worker commit.
Conflicts fail visibly without rerunning the model. Completed and
failed publication attempts retain usage artifacts. The existing lease-loss path does not
submit a canceled job's returned usage artifact; cancellation therefore does not yet provide
a complete durable per-worker usage receipt.

This initial lane is for bounded source/file tasks. It omits existing dependencies, build
outputs, VCS/runtime metadata and secret files using the origin publication policy; custom
`.gitignore` rules are not evaluated. The snapshot limits are 20,000 entries, 128 MiB total,
20 MiB per file and 64 directory levels. Included symlinks, unsupported entries and oversized
trees fail visibly. Every new or modified file must be owned, including tool-generated caches;
put disposable tool output in the worker's private temporary directory. Empty-directory-only
changes and file/directory replacements are unsupported. Browser, MCP and attachment inputs
are unsupported in this lane; opted-in scoped jobs requiring them fail explicitly before
executing instead of silently dropping capabilities. Native subdelegation and active-turn steering are disabled
inside this experimental lane; controller group/worker cancellation remains authoritative.

Shell tools receive a restricted filesystem policy, not the runtime's normal full-access
policy. Cancellation first asks Codex to stop, then terminates the observed process tree;
normal shell/background processes are covered. An unconfirmed shutdown stops the runtime
from taking more work. Descendant polling on macOS is not an
OS-enforced containment guarantee against intentionally detached double-forks. Local apply
can roll back ordinary write failures but is not crash-atomic across multiple files. These
limitations are reasons to keep the lane experimental.

The default file-generation shortcut remains unchanged until the new lane is validated. It
has no execution tools: asking it to wait does not execute a timer. Prior poem-generation
timings measured that shortcut and do not benchmark the experimental native lane.

## Signals To Capture

Every top-level agent lease should expose enough timing to tell whether work was actually parallel:

- `queuedAt`: agent job creation time.
- `leasedAt`: when a runtime acquired the job.
- `queueWaitMs`: elapsed time between creation and lease.
- `leaseAttempts`: how many times the job has been leased.
- `leasedByRuntimeId`: runtime that acquired the job.
- `agentHandle`: normalized top-level agent handle for the job.

The controller currently includes this as `leaseMetrics` in `/agent/lease` responses and `run.progress` lease events. Write-heavy fanout also carries per-job `writeScope` metadata in job metadata and run events.

### Comparing one agent with optional help

1. Use fresh chats and clean checkouts of the same revision. Alternate **No helper** and
   an invited helper on the same task, primary account, model, tools and test command.
   Include a task with independent edits and a control where the edits depend on each
   other. Record any other delegation, including native helpers.
2. Time from pressing Send through the final result, including verification. Record
   `parallelDecision.split` and `parallelDecision.planningMs` when present. Planning
   happens before jobs exist. A single-agent space limit skips the call and records
   zero planning time. Time the entire send to include eligibility checks too.
   Measure the wait for each lease, each writer's duration,
   the gap from the last writer finishing to the check starting, and the check itself.
3. Use distinct runtime IDs and overlapping tool activity to establish concurrent work.
   For parallel edits, also capture interleaved file changes attributable to both writers
   on comparable clocks. Overlapping leases alone show scheduling. Git save times can
   be sequential even when edits overlap.
4. Inspect each writer's `origin/apply` result for sync, conflict or error evidence.
   Grade the saved tree from a clean checkout with the same independent tests in every
   trial. Report total times and pass rates, including solo fallbacks and failed trials.
   Break out actual splits so a fast fallback cannot be mistaken for a parallel gain.

For filesystem checks, distinguish runtime setup from worker edits. Capture a prepared workspace
baseline or declare exact bootstrap asset hashes before execution; do not ignore an entire
guidance directory. Protect existing and read-only files, reject unexpected or altered support
files, and verify proposed and published paths against the owned scope. Keep original failed
checks intact when later analysis explains a fixture-boundary error; label a replay of retained
evidence separately from a new live run.

Write-scope metadata is explicit. The controller does not infer editable paths from
natural-language prompt text or file names inside prompt prose.
Structured paths do not require a recognized extension: top-level `.txt` files,
extensionless files and supported directory/glob scopes are valid. Each path and
scope field is validated before dispatch. Malformed explicit scopes, conflicting
scope declarations or more than 12 unique paths in either path list become
`coordination_required`; invalid entries are not dropped and cannot fall back to
`unscoped`. Missing scope metadata retains the existing dispatch defaults.

Write-scope modes:

- `owned`: the agent may edit only the listed `ownedPaths`; other listed paths are read-only.
- `read_only`: the agent can inspect context without writing.
- `unscoped` gives access to the whole space. Writers named together usually take turns in mention order (`inTurns: true`, [Local-engine turns, 11.22](Local-Engine-Turns.md#1122-a-message-to-several-agents)). An [optional helper](#asking-for-help-on-one-message) can write concurrently in a separate checkout.
- `coordination_required`: invalid, missing or overlapping editable scope was detected; the runtime-agent completes with a coordination-required answer and does not edit files.

## Runtime Final-Output Modes

Runtime jobs should use the narrowest final-output contract that still gives Studio the machine-readable data it needs:

- `strict_structured`: default for executable automation. The Responses API receives the JSON schema because Studio needs `summary`, `files` and `actions` to apply file changes or render product actions.
- `schema_free_structured`: planning/checkpoint turns still prompt for a parseable JSON object, but the API-level schema is disabled because lead synthesis and action planning proved more reliable without strict final-output enforcement. Studio validates/parses after the model returns.
- `plain_text_report`: pre-observed read-only worker lanes produce evidence prose. They should not be forced through the JSON final schema because no file/app action is expected.
- `plain_text_write`: ordinary required or conditional workspace-change jobs use tools and finish with a short summary; actual file changes are collected from disk. Conditional review can finish with an evidenced no-change result. Required prior-context retrieval does not change this format. Read-only and coordination-required scopes retain their restrictions.

The selected mode is recorded in the runtime prompt-context artifact as `finalOutputMode` so no-final failures can be debugged without reverse-engineering prompt shape.

## Routing Preflight Contract

Ambient multi-human turns dispatch an evaluation job to each active agent. The main agent applies the pinned group-participation skill to the latest turn and supplied history, then answers, claims, corrects, or declines with `NO_RESPONSE`. Runtime preparation and the routing preflight below may already have run before a decline; silence does not imply zero runtime or provider work. The controller suppresses the decline and defers ambient managed-AI user billing until visible speech. There is no shipped conversation-only early participation gate. See `docs/Group-Conversation-Participation.md`.

Multi-agent dispatch and recovered-context routing are now skill/model-authored decisions, not frontend or runtime natural-language keyword rules.

Before a normal root turn enters detailed planning, the runtime asks for one small structured routing object:

- `route`: `direct`, `multi_agent_candidate`, `cross_chat_lookup`, or `write_coordination_required`.
- `requiresContextLookup`: true when necessary prior conversation/thread/context evidence must be retrieved because it is absent from the supplied current conversation.
- `requiresCommandExecution`: true when a separate fresh observation of workspace, process, Git, or other current tool-observed state is needed. The CLI transport for context retrieval does not itself set this flag.
- `workspaceFileChangeRequirement`: `none` when no mutation is requested, `conditional` when inspection or validation determines whether edits are warranted, or `required` when success needs actual workspace changes. A map, page or site the person asks for is files, so making one is `required`: that turn runs in the lane that writes files, which cannot hand the work to Instafy's browser. A request that needs Instafy's browser to find something before a change stays `none`. This is independent of either evidence requirement.
- `observationCommands`: up to three proposed current-state observations, which the host runs itself before the main agent starts. It accepts a command only when every argument is on its lists: `pwd`; `ls` with short options; `find START -type f|d [-not -path PATTERN] | wc -l`; `git` or `instafy git` with `status`, `diff`, `log`, `show`, `branch`, `remote`, `rev-parse` or `ls-files` and the common options to read with (the table in `packages/runtime-agent/src/jobs/routing_pre_observation.rs`); `instafy agents status GROUP` and `instafy agents capacity`; `instafy automations create|update`. One proposal may chain up to three of them with `&&`.
  - Paths are relative and have to stay in the space's folder, with links followed, and the paths of one command may have at most 1,000 bytes together. git reads the repository that the folder's `.git` names or, without one, the folder's own `.instafy/.git`. It uses no repository above the folder and asks no server.
  - A command gets no input. After 10 seconds it is stopped, and the observation counts as timed out. On macOS and Linux it is told to end, together with what it started, and 2 seconds later it is killed; elsewhere only the command itself is killed, at once.
  - When one proposal is refused, the host runs none of them. The observation requirement then stays for the main agent under its normal permissions, as it does when there is no proposal.
- `selectedSkills`, `reason`, and `confidence`: observability for why the route was chosen.

Write permission and completion requirements are separate. Controller `writeIntent` and
`writeScope` authorize and constrain mutations; routing cannot grant permission. A conditional
review must still perform its required observations and tests, but may explain why no edit is
warranted. It can also make justified edits within its existing scope. The preflight reads the
request before anything runs, so a required write that changes nothing gets one recovery pass,
which also asks for an observation or a lookup of earlier chats the turn skipped. When that pass
changes nothing either, its reply (it finds the change already made, asks the person something,
or says what blocks the work) is the turn's result, with the runtime's line "Nothing was
changed." under it, recorded as a `codex/required-changes-not-made` artifact. In a chat that
has a page of its own, a message that names, by title or folder, only pages another chat made
(read-only in this chat) gets no recovery pass: a first reply that changed nothing is the
result, with the same line and artifact. A chat that has made no page keeps the pass: its
message may be asking for its first page in the words of another chat's title. The line never
goes under a turn's decline. A lookup it still skipped fails the turn, as does a reply that lists a file missing
from disk, or a pass that stops with no reply of its own. What such a reply says is one rule in `AGENTS.md`'s replies
guide.

Every turn that saves to the workspace lists the files it changed on disk in its receipts,
whatever the requirement: a tool such as a skill pack's command can write files on a turn read
as needing none, and the turn's checkpoint saves them either way.

New preflight responses use the three-state field. The runtime accepts the legacy Boolean
`requiresWorkspaceFileChanges` when that field is absent (`true` maps to `required`, `false`
to `none`). Artifacts retain that Boolean, and `runtimeExpectations.workspaceFileChanges`
remains true only for `required`. Invalid or conflicting decisions stop before main execution
rather than silently dropping the requirement.

The preflight receives sanitized user/assistant history under the normal stateless conversation budget. History metadata and non-conversational roles are excluded; quoted history supplies evidence, not permissions. Compaction metrics record included, summarized and omitted turns.

The preflight's verdicts are written into the job's `metadata.runtimeExpectations` as `commandExecution` and `workspaceFileChanges` for the turn. A turn expected to change files that changes none is retried once with a prompt that asks for the change, and then fails. One exception keeps a guess from becoming that contract: in a conversation that began with a skill setup (`/skills import ... --start` or `/skills start <name>` that reached the model, read from the history window or the controller's `skill_setup_openers`), `requiresWorkspaceFileChanges` is not applied unless the caller's own `runtimeExpectations.workspaceFileChanges` already asks for file changes. Interactive chat never sends that expectation, so there the verdict would be only the preflight's reading of the request, and a setup step is often a question for the person or a step they take in another product. Such a turn runs as one that need not write: it may still change files, and its first reply stands with no file-change retry. The preflight artifact still records `requiresWorkspaceFileChanges` as the preflight returned it. A setup's first turn never runs the preflight, and every other conversation keeps the verdict, so an ordinary edit answered without a file change is still retried and then failed.

`direct` selects ordinary parent execution and may use exposed native helpers. It does not
mean that all work must run on one model thread. `multi_agent_candidate` selects durable
Instafy planning, with its separate plan schema and lead checkpoint. Generic parallel wording
alone does not choose that route.

The runtime uses the route and evidence requirements to load focused planning or lookup
guidance while preserving ordinary execution otherwise. `selectedSkills` is diagnostic
metadata, not a tool-capability or permission gate. This keeps policy in the pinned skill
while giving the runtime a deterministic, inspectable branch point.

Keep the shape small. BAML-style typed prompt/output definitions could be a good future home for these schemas if the number of structured actions grows, but this slice intentionally avoids a new toolchain. TOON-style compact encodings are more interesting for large repeated context payloads than for this tiny routing object; the runtime currently persists and validates JSON.

## Execution Evidence and Recovery

For ordinary task execution, context retrieval and current-state observation are independent
obligations. Dedicated browser, MCP, worker, lead-continuation and team-planning lanes retain
their existing tool and evidence contracts. A successful
conversation lookup cannot satisfy a separately required workspace observation, and a
workspace read cannot stand in for prior conversation evidence. Explicit lookup flags take
precedence over legacy metadata, including explicit `false`; links alone do not waive a
required lookup.

Evidence comes from successful terminal command receipts, with exact argv retained separately
from display text. Failed, incomplete or malformed receipts do not count. The recognizer accepts
bounded literal read sequences conservatively: a successful `&&` segment proves its reads,
while earlier commands before a semicolon or newline are not proven by the final exit status.
A `|` pipeline counts as one observation of its first command when every later stage only
formats output (such as `head`, `tail`, `grep`, `wc`, `sort`, `jq` without `-n`, `--arg` or
file operands, or `python3 -m json.tool`). Without pipefail a pipeline's exit status proves
only its last stage, so a pipeline never proves a conversation lookup, and a failed first stage
can still be credited as an observation; its error text stays in the output because an earlier
stage may not discard stderr. Stderr may go to `/dev/null` only on an unpiped command or a
pipeline's last stage; any other redirect is rejected. Commands that only print literal text
(`echo`, `printf`, `yes`) never count, piped or not. Short read flags such as `grep -h` and
`ls -h` are reads, while `--help` and `--version` are not. Of Instafy's own commands, a
known-safe `instafy git` read, and `instafy agents status <id>` and `instafy preview list`
(the space's open previews) with or without `--json`, are observations; its conversation and
context lookups are context retrieval, and any other `instafy` command is neither.
Unsupported shell shapes may remain unrecognized even if a read actually occurred. Legacy
single-command interpreter receipts remain generic execution evidence, not proof of correct
program semantics or answers. This classification does not grant execution permission.

The existing single recovery attempt preserves the original tool permissions, write scope and
final-response format. Its feedback names missing evidence and reports fixed diagnostic counts
without replaying raw scripts. Successful evidence is accumulated across attempts, including
when a provider reuses event IDs. Failed pre-observations do not satisfy a requirement, and
cancellation interrupts recovery backoff. Missing context retrieval remains blocking after the
retry; an ordinary observation-only job retains the existing warning path when its retry
produces a usable result. The job keeps the first attempt's answer, records a
`codex/final-message-kept-from-attempt` artifact and still merges the retry's evidence when all
of these hold: the retry ran only for missing command observation; the first attempt completed a
command that ran a program beyond literal output (`echo`, `printf`, `cd` and here-documents do
not count, while an unsupported read shape does); the retry returned no actions and wrote no
files; and the retry brings no answer of its own (an empty or fence-only reply, a lead-in line
before empty fences, an internal fallback, a transient upstream error, or a reply from a retry
that ran no such program, where a failed `grep` still counts as having run). The saved provider
thread remains the retry's. The `codex/routing-evidence-recovery` artifact records cumulative
requirements, evidence and receipt counts, not command contents.

## Context Recovery Contract

The intended memory model is explicit recovery, not global agent memory.

- Same-chat follow-ups can use the parent transcript, Team plan evidence rows, inline conversation/thread/message refs, and same-conversation context cards.
- Linked agent threads are durable lanes for a scoped agent. If a follow-up should update that agent's local memory, continue in that thread or post to it with `instafy chat --conversation <threadId> ... --no-wait --json`.
- New or unrelated chats with the same handle do not automatically inherit old provider thread state. The lead should recover context with `instafy agents context list --json --query "<topic>"`, then `instafy conversation search "<topic>" --include-threads --json`, and only `instafy conversation show <conversationId> --json` for the best match.
- Compact context cards are an index/cache for durable cross-chat facts. They should point toward the right conversation/agent/thread or summarize durable conclusions; they should not become transcript dumps.
- Soft topic focus and current work direction live in context cards plus conversation/thread refs, not a separate controller object. Cards can say which agent/thread is focused on which paths/domains and what remains open, but they are hints rather than locks.
- Before broad or cross-chat work, leads should search cards and conversation history to avoid duplicate investigation. If overlap exists, the skill decides whether to reuse evidence, ask the prior thread one focused question, split the new work orthogonally, or explain the coordination requirement.
- Raw runtime/Codex debug traces such as `.codex-runtime*`, `.codex-runtime-fallback`, `.codex/sessions`, and runtime logs are not user-facing conversation memory. They are allowed for debugging only when the user explicitly asks for logs; cross-chat recovery should use the Instafy context/conversation CLI contract above.
- If recovered evidence is enough, answer directly and cite the relevant handle/thread/card. If it is not enough and one prior focused thread is clear, ask that one linked thread. Escalate to multiple prior threads or a new `multi_agent_plan` only when the follow-up itself is broad or cross-domain.

## Scenario Matrix

| Scenario | Expected behavior | Current coverage |
| --- | --- | --- |
| One prompt mentions two agents, no thread cue | Two top-level jobs, both inline in the parent conversation. | `multi-agent-dispatch.spec.ts` and `chat-assistant-toggle.spec.ts` |
| One prompt mixes inline and explicit linked-thread wording | Only the explicitly split agent gets a linked thread. | `chat-assistant-toggle.spec.ts` |
| Prompt says not to create a thread | Negated thread wording stays inline. | `agentCollaborationPolicy.test.ts` |
| One runtime leases read-only fanout | Controller can lease a read-only batch together, but runtime-agent serializes process-env-sensitive Codex/tool execution inside that runtime. | runtime-agent unit tests, controller lease filter tests, manual Studio smoke |
| One runtime encounters write-capable fanout | Exact write-scoped siblings can share a batch; eligible direct-proxy workers with disjoint scopes run concurrently. Other writes retain their serialized path. | runtime-agent batch/direct-worker unit tests, controller lease filter tests |
| Skill-authored plan requests `runtimeRouting.strategy = "spread"` | Worker jobs are not pinned to the parent runtime, can bypass preferred-runtime lease restriction, and are excluded from read-only batch slots so one runtime cannot grab the whole spread. The controller may request additional runtime slots from the provider. | controller/runtime-agent unit tests; 2026-05-26 Studio smokes |
| Two runtimes lease fanout with spread-safe jobs | Jobs split across runtimes; `leaseMetrics` identifies each runtime. | `multi-agent-dispatch.spec.ts`; 2026-05-26 Studio smokes |
| One sibling succeeds and one fails | Each agent posts its own final outcome; one failure does not suppress sibling success. | `multi-agent-dispatch.spec.ts` |
| Agents have distinct handles but no stable agent id | History/provider state stays scoped by handle. | controller unit tests |
| User requests bounded parallel inspection within one parent task | The skill may choose exposed native helpers under the ordinary parent execution contract; a durable plan is not forced by parallel wording. | runtime prompt contract tests; live policy evaluation pending |
| Native helpers execute inside one parent job | Real child tools can overlap within the native limit, inherit the parent proxy scope, and stop before the parent job releases its execution environment. Root diagnostics retain their narrower coverage label. | `native_subagents` proxy integration tests for V1 and V2/code-mode; live-model performance evaluation pending |
| User explicitly requests separately tracked Instafy workers and a lead checkpoint | The lead emits a generic `multi_agent_plan` before substantive inspection or edits, preserving the requested mechanism and worker count. | skill/runtime contract tests and manual Studio smoke |
| Skill emits a generic `multi_agent_plan` for broad read-only work | Controller creates sibling top-level jobs from skill-authored handles, prompt segments, and `writeScope.mode = read_only`; there is no security-specific frontend fanout. | runtime-agent action tests, controller `multi_agent_plan` tests, frontend policy test, manual Studio smoke |
| Skill emits `multi_agent_plan` with write-scoped siblings | Controller passes per-agent `writeScope` metadata through normal dispatch; disjoint scopes run normally and overlapping/missing scopes become `coordination_required`. | controller write-scope tests plus `multi_agent_plan` metadata tests |
| Skill-authored siblings reach mixed terminal states | Controller queues a lead continuation checkpoint after all worker siblings complete, fail, cancel, or expire. A worker the controller fails before any runtime ran it (the idle sweep's stranded platform jobs, a runtime limit wait's give-up or refusal) counts like a canceled one: it never wakes the lead early, and failing the last live worker runs the checkpoint, once per plan however many sweeps fail its workers. A limit wait's refusal ends the wait, so the lead it queues that way fails with the same reason in the same tick. The checkpoint reports durable sibling status; the lead decides whether to synthesize, delegate follow-up work, answer directly, or ask the user. | controller `multi_agent_plan`, `self_hosted_platform_lane_tests` and limit-wait tests; integration coverage pending |
| A lane runs out of turn time with work left | Shortly before the hard limit (`CODEX_RUN_TIMEOUT_SECONDS`) the runtime steers a plan lane's live turn once to save its work and end (`INSTAFY_TURN_WRAP_UP_SECONDS`, default 120 s before the limit; 0 turns it off). Other turns (a person's own, a lead's) get no wrap-up. A lane with continuations left also gets `INSTAFY_TURN_CONTINUE_FILE` (each attempt starts without one); the note it writes there becomes `agent/turn-continuation` (`endedBy: "agent"`). A turn the limit stops anyway asks for one too (`endedBy: "time_limit"`), with its last commands as the note when it wrote none, keeps its run log, and is not rerun in-process. Its edits are not saved by that turn: it keeps its record of how the folder began (`turn_baseline`), and the continuation, which names it (`continuation.of`), begins from that record, so its save counts the stopped turn's edits too (on the same runtime; on another runtime the unsaved edits are not there). The controller starts the same lane again in the same group, on the runtime that ran it, with its own prompt and the note: at most two continuations per lane, the last marked so (it gets no continue file), none for a stopped group or a cancelled or expired lane, and none when the plan's send ran on Instafy AI and the org could no longer pay for another managed prompt. Continuations, like a lane's first turn, are not charged a prompt of their own. The group stays open meanwhile, so the lead checkpoint waits for it, and the lead reads the continued job's line as superseded by its continuation. A continuation that stops on a short provider rate limit is retried as that turn. Studio reads the rerun the same way (from the new job's `continuation.of`/`rateLimitRetry.of`, or the group status's `retriedAs`/`retriedFor`): the lane's chip shows its newest run, the stopped run never counts as failed, and one quiet line under the team card (and at the end of the stopped run's trace) says it continued, with a link to the continuation. Every ordinary turn also records `agent/turn-timings`: each command's start and duration, the wrap-up, and the steps tools append to `INSTAFY_STEP_TIMINGS_FILE` (one JSON object per line). | runtime-agent `jobs::turn_continuation`, `jobs::turn_baseline` and the `turn_wrap_up` proxy integration tests; controller `multi_agent_plan::turn_continuation` and `self_hosted_platform_lane_tests`; Studio `planReruns`, `MultiAgentPlanEntry` and `PlanRerunNotice` unit tests and the `plan-rerun-notice` component spec |
| A lead's turn (the person's turn it plans in, or a checkpoint) stops on a short provider rate limit before it acted | When several teams start at once on one upstream, a lead's first request can land in an exhausted window. A lane that stops this way runs once more in its group; any other turn goes back to the queue instead of failing, up to three times, as a runtime stop puts back the turns it cut off: the same job and run, the run shown as queued again (`progress_stage` `requeued`, `metadata.interruption.reason` `upstream_rate_limit`), and no failure posted. No runtime leases it before `payload.rateLimitRetry.heldUntilMs`: the stated wait plus a per-job jitter (as for lanes), never before its upstream's pacing cooldown ends, and at most 60 s. The rules are the lanes': the shared provider rate-limit kind (`run_failure_fixtures.json`) with a stated wait of at most 30 s (never a usage limit, quota, auth or other 4xx, or a rate limit with no or a long wait); the turn ran no command (the runtime's routing pre-observation aside), MCP tool or file change, posted no visible reply and started no job; at most three times per job (`payload.rateLimitRetry.attempts` counts them; one re-run was not enough when four teams started at once on an upstream that takes two requests per 30 s). A team's lane, a terminal command and a turn bound to a person's own or a shared browser are not requeued this way. The attempt's rate limit still teaches the pacing. Billing does not change: a failed attempt finished no model turn, and the send's one flat reserve stays with the job and covers every attempt, including a routing call an attempt made before it was refused. If nothing leases it, the requeued-job expiry fails it with a message. | controller `turn_rate_limit_retry` unit tests and `turn_rate_limit_retry_tests` (through `/agent/complete` and `/agent/lease`); grader `octo-turn-grade` timing line |
| Plan on a desktop or self-hosted runtime whose workers or lead have no AI connection of their own | Such workers could run only on that private runtime, which never runs platform AI jobs: a reuse plan pins them there, and a spread plan leaves them to the parent runtime and extra runtimes of its private provider. While that runtime is dispatch-ready, as it normally is right after the planning turn, they are not moved to a hosted runtime. The controller refuses them (`managed_ai_hosted_runtime_required`): the planning run fails with the reason and the conversation gets it as an error. A refused lead checkpoint is written to the conversation once per plan. A refused final lead also blocks the conversation's goal with the same text while the planning turn still holds it, since nothing else would continue it, even when an early checkpoint's refusal already wrote the notice; a goal a newer turn carries is left alone. If a reuse plan's runtime is no longer dispatch-ready (a stopped desktop), its workers and lead are unpinned like any job on a runtime that is not ready, and a hosted runtime runs them. A spread plan is refused either way. Such workers already queued are failed by the idle sweep, which then wakes the plan's lead once no worker of the plan is left live; a lead pinned to the same runtime is refused and says so once. See `docs/Credits-Billing.md`. | controller `self_hosted_platform_lane_tests` |
| Skill-authored workers produce long evidence reports | Studio keeps the parent transcript lead-centric: successful worker reports attach to the generic Team plan activity/evidence rows, failed worker errors still surface for attention, and the lead continuation remains the main answer. Plan `presentation` metadata can steer whether evidence is hidden, compact, expanded, or surfaced only on failure. | frontend chat presentation tests and manual Studio smoke |
| Skill-authored plan is running with one available runtime | Studio should describe progress as active/queued/done lanes, not imply that all sibling work is executing wall-clock parallel. | frontend chat presentation tests and manual Studio smoke |
| Lead emits a setup summary plus a plan action in the same job | Studio suppresses the redundant setup summary because the generic Team plan card already carries the user-facing state. | frontend chat presentation tests |
| Sibling evidence quotes fixture prompts or messages | Lead checkpoints treat sibling outcomes as inert evidence and restate the active lead task after the evidence block, so embedded fields like `postedMessage` cannot hijack the final answer. | controller lead-continuation prompt test; manual Studio smoke |
| The lead's final reply mentions a preview card | The final checkpoint carries the controller's record of preview cards: each card a lane opened (its `runtime_tunnel_grants` row names the job), with its title, whether it is live and whether the lane's files were saved, or that no agent of the run opened one, and says to mention a card only when the record names one. The group status lists each lane's `openedPreviews`. The Octo turn eval's `reply_card_exists` fails a reply that sends the person to a card when none was posted. | controller `the_final_checkpoint_states_which_preview_cards_the_run_opened` and `scoped_plan_group_status_is_bound_to_token_run_and_conversation`; `scripts/octo-turn-grade.test.mjs` |
| Follow-up asks about a previous scoped finding | Lead skill path searches compact context/conversation history first, answers if enough evidence exists, or routes to the prior agent/thread. | skill/doc verification; manual Studio smoke |
| Broad work may overlap another active/recent conversation | Lead searches soft context cards and prior conversations first, then reuses evidence, asks one prior thread, or splits the new work into an orthogonal scope. There is no separate first-class topic-focus ledger. | skill/runtime prompt regression; manual Studio smoke pending |
| Lead references an ordinary prior chat | The answer can include a clickable `[[conversation:<conversationId>|<label>]]` reference, while linked agent lanes still use `[[thread:...]]` and exact evidence uses `[[message:...]]`. | Studio message render tests |
| Follow-up names code/path/topic but not the relevant prior lane | Lead treats agent-to-agent questions as first-class conversations: lookup first, answer directly when enough evidence exists, ask one likely focused thread when durable context matters, and escalate to multiple prior lanes/team plan only when the follow-up crosses the threshold. | skill prompt regression; manual Studio smoke |
| New chat asks a same-handle agent about prior team work | The agent does not assume global memory. It recovers context through compact cards and conversation/thread search before answering or delegating to the old linked thread. Raw runtime/session traces are rejected as user-facing evidence. | skill/runtime prompt regression; 2026-05-31 Studio smoke |
| Prior sibling thread is the right focus for a narrow question | Lead posts one focused `@agent` question into that linked thread, preferably non-blocking from an active runtime turn, instead of polling all siblings or spawning a team. | skill/runtime prompt regression; manual Studio smoke |
| External public repo, documentation, or artifact review needs team fanout | Lead prepares needed sources under the shared project workspace before emitting `multi_agent_plan`. Small generated handoff files can be returned as normal internal `files` entries; larger clones/fetches use runtime tools. Worker prompts and `writeScope.readOnlyPaths` carry exact shared paths/globs. | skill/runtime prompt regression; manual Studio smoke |
| Prepared shared paths feed later workers/follow-up | The lead records compact context cards for reusable prepared inputs and passes shared source roots/paths in worker prompts/scopes. Follow-up recovery uses conversation/context evidence rather than controller-inferred source semantics. | skill/runtime prompt regression; prior-evidence recovery tests |
| External preparation is required before review lanes | Preparation and dependent review lanes do not belong in the same sibling batch because sibling jobs can start immediately and may run on different runtimes. The lead must finish shared-workspace preparation first, then emit the team plan. | skill/runtime prompt regression; manual Studio smoke |
| Prepared source lives in shared workspace | Lead plans can reference prepared workspace paths directly and request `runtimeRouting.strategy = "spread"` for independent read-only lanes, so one shared checkout/fetch can feed multiple runtime workers. Runtime-local `/tmp` paths require `reuse` or self-contained worker fetch instructions. | runtime-agent/controller tests; manual Studio smoke |
| Spread workers receive prepared source roots | Workers use exact shared workspace locators and bounded commands in their lane prompt. Runtime-agent does not auto-fetch repo trees or infer lane files from GitHub URLs. | 2026-05-26 `dao-xyz/borsh-ts` Studio smoke |
| Two write-heavy agents have disjoint explicit file scopes | Jobs get `writeScope.mode = owned` and can lease normally. Prompt text alone is insufficient for editable scope. | controller unit/integration tests; 2026-05-26 Studio smoke |
| Two write-heavy agents touch the same file scope | Jobs get `writeScope.mode = coordination_required`; runtime-agent completes with a coordination-required answer and does not edit files. | controller + runtime-agent unit tests; 2026-05-31 Studio smoke |
| Read-only multi-agent work | Jobs get `writeScope.mode = read_only` and are unrestricted by editable write scope. | controller unit tests |
| A person's message names two agents, may write, and gives neither a scope ("@a do x, @b do y") | Each job gets `writeScope.mode = unscoped` with `inTurns: true`; each later job's `after_job_ids` names every earlier one, and no runtime leases it until they have all ended, whatever AI each agent uses. A Claude Code agent's job names only the earlier agents on other AIs, so a message's Claude Code agents run at once, each in a folder of its own (Local-Engine-Turns.md 11.23). | controller write-scope and lane DB tests (`tests_claude_code_lane.rs`) |
| Credits run out while jobs are queued | Chat should show only the live out-of-credits blocker and vanish after refill. | Runtime & AI/credits UI tests |

## Manual Smoke Notes

- 2026-05-24 manual Studio smoke: a real-composer `write_scoped multi_agent_plan` with five sibling writers (`alpha`, `bravo`, `charlie`, `delta`, `echo`) created five disjoint files successfully on one hosted runtime. Lease timing confirmed same-runtime write-capable siblings were serial, not wall-clock parallel; each worker carried `writeScope.mode = owned`, and Octo's lead continuation remained `read_only`.
- 2026-05-25 implementation checkpoint: `runtimeRouting.strategy = "spread"` is now a generic skill-authored scheduling hint. Spread jobs are unpinned from the parent runtime and excluded from single-runtime read-only batches; the controller can request additional provider runtime slots for the plan.
- 2026-05-26 `dao-xyz/borsh-ts` Studio smoke: a real-composer public repo review prepared the public repo once in the shared workspace, then emitted four explicit read-only scoped workers with `runtimeRouting.strategy = "spread"`. The workers leased across four distinct runtimes and Octo synthesized the final report.
- 2026-05-26 disjoint-write Studio smoke: five explicit write-scoped workers for `multi-agent-dispatch-smoke-20260526h/{alpha,bravo,charlie,delta,echo}.txt` leased across five distinct runtimes and produced the expected files in the shared origin workspace.
- 2026-05-26 overlapping-write Studio smoke: a same-file write request stayed coordination-required/single-agent, created zero `multi_agent_plan` worker jobs, and did not create the target file.
- 2026-05-27 implementation checkpoint: the dedicated preparation action was removed from the controller/runtime contract. The lead now prepares any needed inputs through ordinary workspace/tool work, chooses shared workspace paths such as `handoff/<task>/` or `sources/<label>/`, declares them in `multi_agent_plan.handoffPaths`, and passes exact paths/globs to worker prompts and `writeScope.readOnlyPaths`.
- 2026-05-27 follow-up checkpoint: controller `multi_agent_plan` dispatch now carries only generic handoff path metadata from the skill-authored plan. Workers/final jobs cite source roots/locators because the lead put them in ordinary prompts/scopes, not because the controller inferred source workflow semantics.
- 2026-05-27 shared-FS contract correction: the preferred handoff is skill-driven shared workspace preparation, followed by a `multi_agent_plan` that passes exact paths/scopes. Small internal handoff files use the ordinary `files` contract; larger external prep uses runtime tools before the plan. There is no product-special preparation workflow in this slice.
- 2026-05-31 parent-dispatch hardening: a live Team plan parent job can be marked completed immediately after sibling dispatch and publish the same `run.completed` event shape as normal agent completion. This prevents a leased parent planning job from being re-leased later and duplicating the Team plan if the runtime disappears before `/agent/complete`.
- 2026-05-31 read-only spread smoke: a compact two-lane read-only Team plan over `AGENTS.md` completed without a stale root-agent "Thinking" state; sibling lanes leased on distinct runtime ids when spread capacity was available.
- 2026-05-31 disjoint-write spread smoke: a real-composer `write_scoped` plan with `@alpha`, `@beta`, and `@gamma` wrote three distinct files under `multi-agent-smoke/write-final-20260531a/` across three runtime ids, with each worker constrained to exactly one owned path.
- 2026-05-31 overlapping-write smoke: the system remained safe and did not race same-file writes, but the live agent still sometimes used a noisy coordination Team card. The collaboration skill and runtime planning reminder now state that overlapping same-path writes override the explicit-team threshold and should be answered as coordination-required before emitting a Team plan.
- 2026-05-31 Studio observability checkpoint: the compact Team chip now exposes runtime spread in its tooltip and accessibility label, and expanded worker evidence rows show each lane's runtime id, queue wait, and lease attempts. These metrics stay out of the default visible chip row to avoid adding attention noise to ordinary chat.
- 2026-05-31 lead-continuation checkpoint: lead synthesis prompts now include generic sibling lease metadata (`runtimeId`, `queueWaitMs`, `leaseAttempts`, `queuedAt`, `leasedAt`) as operational scheduling context, so a lead can answer whether a run appears spread across runtimes when the user asks.
- 2026-05-31 shared handoff smoke: a real-composer `dao-xyz/borsh-ts` review prepared one visible workspace checkout under `handoff/handoff-borsh-20260531g/repo`, emitted a two-lane read-only Team plan, passed exact `handoffPaths`/`writeScope.readOnlyPaths` to both workers, and leased the workers on two runtimes (`45a435a3...` and `c1d46c7e...`). No `.instafy/source-prep` contract was involved. The final synthesis produced the expected bigint/finalizer findings, but the lead did not explicitly restate runtime spread despite the prompt asking for it; the collaboration skill now tells leads to preserve user-requested reporting fields in the checkpoint prompt and final answer.
- 2026-05-31 command-status checkpoint: compact command labels now recognize common work embedded inside short shell scripts, such as `git clone` inside a setup script, so public-repo prep can show `Cloning source repo...` instead of only `Running command...`.
- 2026-05-31 cross-chat recovery cleanup: a fresh new-chat follow-up asking which prior borsh-ts lane found the bigint issue stayed single-agent, recovered `@correctness-audit`, linked the concrete `handoff/handoff-borsh-20260531g/repo/packages/borsh/src/bigint.ts:15` evidence, and did not leak raw `/bin/bash`, `.codex-runtime*`, or `Recovered assistant message` text. When older recovered messages do not contain persisted lease spread, the runtime answer now says runtime spread is unavailable instead of inventing it.
- 2026-05-31 command-status cleanup: nested shell/Python context-recovery commands that mention raw runtime session paths are summarized as prior-context work in the compact rail, and final summaries containing those raw traces are treated as unhelpful and replaced by controller conversation/context evidence when possible.

## Next Gaps

- Add wall-clock duration, tool count, and direct trace/message deep links to the same Team/worker inspection path once the trace URL contract is stable.
- Add more live coverage for shared-workspace handoff beyond the verified public-repo clone-once path: multiple source locators, generated handoff files, and cleanup/no-cleanup decisions owned by the lead agent.
- Persist or derive runtime spread into durable conversation evidence consistently enough that future cross-chat recovery can answer "one runtime or multiple runtimes?" for older team runs without relying on the lead's prose.
- Add a deterministic UI lab for delayed/failing fake agents so manual QA can inspect queued, running, failed, and completed states without spending model credits.
- Add runtime-agent telemetry that reports per-job wall time, tool count, and whether hidden Codex subagents were used inside the turn.
- Add full integration coverage where a live lead emits `multi_agent_plan`, siblings save context cards, receives a lead continuation checkpoint, and a follow-up uses saved context without hard-coded domain routing.
- Add automated e2e coverage for Team plan evidence row deep links into worker job traces and exact messages.
- Add fake-agent UX fixtures for `presentation.workerEvidenceVisibility` modes so skills can steer attention without domain-specific UI.
