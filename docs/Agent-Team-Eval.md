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
