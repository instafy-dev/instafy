# When does another agent help?

Run the [native helper benchmark](../packages/runtime-agent/README.md#native-helper-benchmark)
first. It measures the job processor with fixed responses, a real shell and no model account.
One agent issuing two commands together is the most useful comparison for a pair of agents.

## Check the experience

On a phone and desktop, start with a fresh test space and a short task. Record the time from the
first usable composer to a useful answer, separating human sign-in time. Save a change with one
agent and ask for another opinion. Count every tap through adding a second handle, first with the
existing account and then with another account. Check the recipient, account, draft text, optional
read-only setting, conversation and default agent before and after the detour. For a computer-bound
login, return to the phone after setup and wait for the intended agent's reply. Include a signed-out
and an unavailable login. Report simulated steps separately from a live account journey.

## Observe delegation without prompting for it

Start with the unmodified request. The [case set](../scripts/agent-choice-cases.mjs)
includes an invitation, a trip with a service change, a mobile layout comparison,
a small billing fix and an event launch decision with ten source files. Every
case works offline. The optional `opening` request combines the launch,
design and billing work in a single meeting handover with 17 input files.
It reuses the same evidence, so report it separately from the five cases.
The checks measure facts, constraints and saved work.
They cannot rate writing style or the quality of a design beyond the supplied brief.

```sh
node --test scripts/agent-choice*.test.mjs scripts/agent-team-eval.test.mjs
node scripts/agent-choice-eval.mjs plan launch
node scripts/agent-choice-eval.mjs plan launch solo
node scripts/agent-choice-eval.mjs plan launch assisted
node scripts/agent-choice-eval.mjs grade < attempt.json
```

The commands generate fixtures and score results locally. Only an authorized
person running the prompt in Instafy incurs model usage. For each of
`writing`, `planning`, `design`, `coding` and `launch`, start a fresh test chat
from the same input tree for each condition. Keep the case definitions and
answer keys outside the workspace. Copy only `files`, then send `prompt` to
the same lead. Keep model, tool access, runtimes and budget fixed. Rotate
condition order on repeats. Pick a time limit and a maximum number of sends
ahead of time. Stop on an account error and record that attempt.

- `auto` leaves the decision to the agent. Count what actually happened.
- `solo` requests no delegation and permits concurrent tool calls. Record the
  prompt with each run. Earlier versions said “in parallel”, a routing phrase
  for the research-team skill. Keep those runs separate when comparing timings.
- `assisted` requests one native helper for an independent check. Only run
  this comparison where the tool is supported. Preserve instruction misses.

Use the capture format below for `jobs`, plus `id`, `agentRole` and `parentJobId`
from the job records. Include all related jobs through the final answer in
creation order. Use `leadJobId` when more than one job has no parent.
For teams keep `planGroupId`, `planContinuation`, `planRateLimitRetry`,
`planUserInputContinuation` and `checkpointKind` when present. The grader
checks the final linked lead response, even if a different handle takes over.
It retains failed attempts, including their time and usage, while counting
a resumed worker assignment only once.

In `attempt.json` supply `task`, `condition`, `jobs` and a
complete `saved` map of final file contents, including unexpected files.
Check file modes, the starting tree and account separately. For each job,
set `nativeHelpers` from observed child-thread or tool records. Use an empty
array only with evidence of no helpers. Leave the field out if unknown.
For each verified helper include a unique `id` and optionally its incremental
`usage` of `input`, `cachedInput` and `output` tokens. Deduplicate inherited
parent calls and count each child once. Missing usage keeps the total unknown.

The grader reports the router's choice separately from observed work.
A direct turn can use native helpers. A team plan can end before any worker
starts. A single job can issue simultaneous tools. Grade the lead's answer,
include failures and compare end-to-end time, retries and usage only alongside
correctness. A faster wrong answer is a failure. Record elapsed time to a
correct result only on successful trials. Never infer a saved profile or a
different AI account from a native helper. Owner-directed cross-account turns
are a separate experiment.

## Compare coding outcomes

The [planner and grader](../scripts/agent-team-eval.mjs) run offline. Sending the resulting
messages in an authorized test space uses real account quota. Keep that step out of CI.

```sh
node --test scripts/agent-team-eval.test.mjs
node scripts/agent-team-eval.mjs plan builder inspector
```

Set up the three files in `files` exactly as printed. Start each trial in a fresh conversation
on the same Git tree. Keep the grader and answer key outside the space. Send the corresponding
message from `prompts` once. The agent fixes two independent conversions and reviews a third
file without changing it. The small edits have exact answers so the grader can check saved file
contents without running code written by a model.

| Mode | What to verify |
| --- | --- |
| `solo` | One handle does the work. It may run tools concurrently. |
| `native` | The same lead starts one native helper and returns its review. Verify the tool event. |
| `ordered` | The owner addresses two handles in sequence. Check the second agent's own review. |
| `current` | The lead sends a single placed request to the second agent on the same runtime. |
| `separate` | The same task uses another idle runtime with the same memory requirement. |

For a first pass, run solo once per account, then one ordered case with both. Test the two
placement modes with the same pair of compatible handles. Compare native helpers only where
available. Use a fixed time budget per trial and keep unsuccessful attempts. For a performance
decision, repeat with the order rotated, separate cold starts from warm starts and vary one
factor at a time. Two processes on the same computer can demonstrate scheduling but share hardware.

## Score saved results

Use a private working directory. Supply the following JSON object on standard input to
`node scripts/agent-team-eval.mjs grade < attempt.json`. The process exits with 1 for an
unsuccessful attempt. The output omits replies, code, paths, account names and runtime IDs.

- `mode`, `lead` and `second` identify the plan and the two handles without the @ sign.
- `saved` maps the three filenames to the full contents read from the final saved revision.
  Set `otherChanges` to false only after checking no additional paths or file modes changed.
- `nativeHelperCount` is the number of verified children in a single job, zero for solo and one for native. Use tool receipts or the parent IDs on child threads. A prompt
  asking for delegation or an assistant saying it delegated does not establish that it happened.
- `jobs` contains every job for this trial, in the [Octo turn capture](Octo-Turn-Eval.md) shape.
  Keep `agentHandle`, `status`, `createdAt`, `leasedAt`, `completedAt`, `summary` and `artifacts`.
  Use ISO timestamps. Add `leaseAttempts`, `runtimeId` from the actual lease, `placement` from
  `payload.required_placement`, and `dispatchTimings` from the corresponding run metadata.
  Use stable per-trial labels in place of runtime IDs. Keep raw artifacts private.

Check the actual account and runtime separately. A configured backup can change which account
ran a task. Review the saved results when formatting alone fails the strict edit or review check.
Keep failures visible when computing pass rates, total usage per accepted solution and retries.

Elapsed time runs from the first job's creation through the last completion, counting overlap
once. For two-job cases, `reviewerLeaseMs` and `reviewerFinishedMs` run from lead creation to
reviewer lease and completion, even if the lead finishes later. For a placed request, `secondCreatedMs` includes the parent’s work up to creation of
the second job. The ordered case can enqueue both jobs together. Its `reviewGapMs` measures
the wait from lead completion to reviewer lease. Inspect
[dispatch and phase timings](Octo-Turn-Eval.md#where-the-time-went) alongside tool timestamps.
Transaction time includes proxy work. Runtime phases can include model calls. Neither may be added
again to elapsed time. Unavailable timings and missing usage stay unknown. The reported tokens are
only the receipts that were present. Root-only receipts omit native child work, and local-engine
jobs may lack a receipt. Do not rank cost when coverage differs.
