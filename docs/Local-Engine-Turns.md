# Local-engine turns

A local-engine turn is an agent's turn that its owner's own Claude Code, signed in on their own computer, carries out. This document calls the mechanism "the lane". Version 1 ran one @octo message that a person chose Claude Code for in Instafy Desktop. Version 2, which the owner decided on 2026-11-19 and which section 11 designs, makes Claude Code an AI provider that any agent can use.

## For people and operators

- **Version 2, decided on 2026-11-19 and being built (section 11).** In any agent's AI settings, @octo's included, a person can choose Claude Code. Every turn of that agent then runs on their own signed-in Claude Code, on their own computer: their messages to it, its automations, goal wake-ups, resends and evaluations. Such a turn waits while none of the person's computers runs the space with Claude Code ready, and nothing falls back to Instafy AI. A teammate's message never runs on someone else's Claude Code: it reaches only the teammate's own agents (11.5). The per-message choice below goes. Until each phase of 11.17 lands, the rest of this section, and sections 1-10, describe version 1 as built.
- **Several subscriptions, decided on 2026-11-22 and being built (11.19-11.21).** A person can set up several Claude Code logins on a computer, each a Claude Code folder they signed in to themselves, name them, and pick one for each agent. One turn runs on each login at a time, so the person's computers can run turns on different logins at once; one computer still runs one turn at a time. An agent can also list backups, more of the person's own ChatGPT sign-ins and Claude Code logins, and once the one it uses reaches its plan's limit, its next turns use the next one with room.
- **The choice.** In Instafy Desktop on macOS, the only platform in v1 (D18), a person can pick **Claude Code for the next message** in the composer. Their own `claude`, signed in on their own computer the way they signed in to it themselves, carries out that one message in the space's folder; every other turn stays on Codex. Desktop asks each Instafy account on the computer once, in a native dialog, before it uses Claude Code (4.2). The reply stays Octo's, with the line "Ran on {Name}'s own Claude Code, on their computer" (5.7).
- **Turning it on.** The controller's `CLAUDE_CODE_LANE_USER_IDS` lists the Instafy user ids the lane admits. It is empty by default, so no lane turn runs (2.11). Before any id goes into it, internal ones included, Instafy records that it has accepted Anthropic's Commercial Terms or has another agreement with Anthropic (7.3), and phase 8's other release gates are met (section 9). Desktop also needs the controller's `GIT_REMOTE_PUBLIC_BASE_URL`, a git remote the person's computer can reach: without it the space's folder there has no repository, and a Claude Code turn fails its pre-flight with "This space's folder on this computer has no git repository" ([Architecture](Architecture.md)).
- **Traffic and credentials.** Only Claude Code's own traffic bypasses the Instafy proxy, under the sign-in the person made in Claude Code. That is a written exception to the proxy rule (7.1, 7.2). Instafy never reads, stores, refreshes, forwards or proxies that sign-in. The credential guard refuses Claude sign-in material in stored credentials and project secrets, and Anthropic API keys keep working (section 6, D23).
- **What a lane job holds.** The turn's text as dispatch builds it for any engine, for the agent's owner, and no runtime pin. It holds no proxy envelope, model-facing controller token, project secrets, device grants or conversation history, and costs no Instafy credits. In version 2 it waits until a computer of its person's in the space, with Claude Code ready, leases it; it runs once, and nothing retries or moves it; each person has at most one lane turn running (2.4, 2.5, 2.9, 11.7).
- **What it cannot prevent** (1.2). Instafy cannot prove that the person typed the message rather than other software holding their session, which Claude account is signed in on the computer, or which client sent it. What a teammate wrote in the space's files can steer the person's Claude Code within the person's own settings: copy files kept only on that computer into the reply or the space, run the space's code through commands the person allowed, and write Claude Code's memory for the folder, which later sessions load. A process a turn starts can outlive it. D22 keeps Codex on the same computer from starting `claude`, but not by every indirect route. Claude Code's tools that reach past the turn, such as messages to the person's other sessions, are open before phase 8 (B.4).
- **Failure codes.** A send the controller refuses gets a code and writes no message: `claude_code_turn_not_allowed`, or `claude_code_turn_unsupported` with the reason that names what Claude Code cannot take (2.2, 11.6). A turn that fails records one of `not_signed_in`, `plan_limit`, `binary_missing`, `binary_unsafe`, `unsupported_version`, `probe_failed`, `bare_default`, `turn_timeout`, `stalled`, `crashed`, `unexpected_configuration`, `unsafe_import`, `unsafe_link` or `preflight_failed`. A turn a sweep or a stop ends records `run_once_interrupted` or `claude_code_machine_stopped`. Section 5.5 gives the sentence each one shows.

Status: version 1 is built and dark, and version 2 (section 11) is designed and being built, dark too. Phases 1-7 of section 9 are built, and everything they add lands dark: `CLAUDE_CODE_LANE_USER_IDS` is empty by default, so no lane turn runs until phase 8 turns it on. Of phase 8's release gates, the Codex command hook that closes the direct launches of `claude` D22's exec-policy rule misses is built too, and it is on for every Codex turn on a Unix runtime (D22, D-M). Phase 0's checks ran on 2026-11-16, on Claude Code 2.1.325, which became the floor on 2026-11-19 (B.4), and an agent drove them at the maintainer's request rather than the maintainer by hand. Appendix B records how they ran, each item's verdict, what they changed in this design and what stays open before phase 8. The live suite passed on 2.1.325 on 2026-11-19, also run by an agent at the maintainer's request, and Appendix C records it. Sections 1-10 are the design, updated with the decisions made while building it (D-A to D-M in section 10), the contracts the packages share and the corrections Phase 0 showed. Appendix A lists where the build chose details the design left open. The design was checked against branch `feat/claude-code-plugin` at 614d275c2, and line numbers refer to that commit; the build found the code they point at by name.

Release prerequisite: before any user id, internal ones included, goes into `CLAUDE_CODE_LANE_USER_IDS`, Instafy records that it has accepted Anthropic's Commercial Terms or has another agreement with Anthropic. See 2.11 and section 9, phase 8. Recorded on 2026-11-19: the maintainer confirmed that Instafy has accepted Anthropic's Commercial Terms. Phase 8's other release gates still apply.

Path shorthand (relative to the repository root):
- RC = packages/runtime-controller/src
- RA = packages/runtime-agent/src
- DA = packages/desktop-app/src
- DRA = packages/desktop-runtime-agent/src
- FE = packages/frontend/src
- SC = FE/screens/studio/components
- MIG = supabase/migrations

Code marked "new" was new in this design; it exists now.

---

## 1. Summary

### What the person does

In Instafy Desktop on macOS, the only platform in v1 (D18), the person picks **Claude Code for the next message** in the composer and sends one message. Their own `claude` CLI carries out that message:
- unmodified;
- signed in through Anthropic's own login;
- running on the computer they are using.

Every other @octo turn keeps running on the Codex engine linked into runtime-agent.

### Controller

One gate admits the turn. It is new (RC/claude_code_lane.rs) and runs inside the single dispatch funnel `process_dispatch_prompt_timed` (RC/dispatch.rs:1031). It admits the turn only when every condition below holds:
- The person's own signed-in session sent the message now, and it carries no mark of anything Instafy wrote, queued, resent or delegated (1.2 covers what the gate cannot see).
- The message is a plain one to the sender's own @octo. It has no attachments and no `/` command.
- The message names a private self-hosted runtime that the sender owns (in v1, their Desktop; the controller cannot tell, see 2.10). That runtime is dispatch-ready and idle, and carries a `claudeCode` capability that the controller attested.
- The person has no other Claude Code turn running or waiting to start.
- The rollout switch `CLAUDE_CODE_LANE_USER_IDS` covers the sender.

The admitted job is stamped `agent_jobs.engine = 'claude-code'`. A CHECK constraint makes the forbidden job shapes impossible to insert, and a partial unique index allows one active lane turn per person.

The job:
- is leased once, within 60 s, and only by its runtime;
- carries no proxy envelope, model-facing controller token, project secrets, device grants or conversation history;
- costs no Instafy credits.

### Runtime agent

runtime-agent branches off before it fetches secrets or installs the proxy environment. It checks the job a second time, then starts the `claude` binary that Desktop handed it as a protected launch value:
- `claude -p` with stream-json output, `acceptEdits`, permission prompts off, user-scope settings only, and an empty, strict set of MCP servers;
- in the space's folder;
- with an environment built from an allowlist that was snapshotted at startup;
- with the person's recorded message on stdin, byte for byte.

It also:
- maps Claude Code's events onto the existing steps, reply draft and reply;
- ends the turn at a top-level `result` once the person's own turn's `result` was read, every top-level `init` has its `result`, no background task is running other than a command, a Monitor watch or an `ambient` task, and each other task that it or one of its subagents started in the background and that names a `run_id` has had the `result` of the turn that answers its notification; when only the follow-up turns of tasks that have ended are missing, it gives `claude` 15 s to start one, restarted after each other turn that runs in between, at most 5 times, and then ends the turn at the results read, unless `claude` exits by itself first, which ends the turn there too when it exits 0, or 1 after a last `result` that was an error, and fails it otherwise (3.6);
- then stops `claude` and kills every process its tracker has seen (3.6); one that escapes the tracker survives (1.2);
- saves the turn's git delta, minus `.claude/`, through the existing checkpoint.

### Traffic and credentials

Only Claude Code's own traffic bypasses the Instafy proxy, under the sign-in the person made in it. It goes to Anthropic, or to a cloud provider or gateway the person set up in Claude Code (3.2). This is a written exception to the proxy rule (section 7). Instafy:
- never reads, stores, refreshes, forwards or proxies that sign-in;
- sets no `ANTHROPIC_*` or `CLAUDE_*` variable but the person's own `CLAUDE_CONFIG_DIR` (D26).

The controller refuses Claude sign-in material in stored credentials and project secrets (section 6). Anthropic API keys keep working as today (D23, decided).

### Nothing retries, queues or moves a lane job

No path retries, queues, schedules, fans out, moves or resumes a lane job by itself. Each path that could do so refuses or fails it (2.9). runtime-agent starts `claude -p` at most once per job.

### Wording

Lane surfaces say "Runs on your own Claude plan, under Anthropic's current terms." only when Claude Code reports a Claude plan sign-in. Otherwise, and before any probe, they say the turn runs under the person's own Claude Code sign-in (3.2). They never say "included" or "free".

### 1.1 Where each policy limit holds

| Limit | Where it holds |
|---|---|
| Claude Code works on the person's own request. No Instafy system prompt. | The runtime never passes a system-prompt flag (3.3). The prompt is the recorded message alone (3.5). The controller never adds the evaluation preamble or splits the text into segments for a lane job (2.3). Under `--setting-sources user`, project memory does not load: the space's CLAUDE.md, and the `AGENTS.md` and `INSTAFY.md` it imports, reach the turn only as files Claude Code chooses to open (3.3, 7.5). Phase 0 item 2 held on 2.1.325, with caveats; its `claude-md-and-agents-md` variant, its positive controls and the floor version are still open, and it gates phase 8 (9, B.2, B.4). |
| No turn whose text Instafy wrote: evaluations, plans, automations, hand-backs, goal wake-ups, queued or automatic resends | The gate requires a person trigger and refuses all of these: delegation, a queue entry, a goal wake-up, a hand-back, a site ask, an automatic retry, a system turn, `dispatchContent`, special-dispatch metadata, a thread kind, and a message recorded earlier (2.2). The CHECK forbids plan roles (2.1). The runtime refuses such jobs too (3.9). |
| One turn the person starts, in the foreground | Lease once, within 60 s (2.4). A busy computer or chat is refused at send and never queued (2.2). One active lane turn per person (2.1). No retry, replay, requeue or move (2.9). The runtime's end-of-turn rule and process cleanup (3.6). |
| Only the person who owns the Claude login, on their own runtime | Runtime owner = sender (G6). The lease clause checks the same (2.4). Desktop grants the lane to one consenting Instafy user, and the runtime checks the job against that user (3.9, 4.3). |
| Instafy never stores, forwards or proxies Claude tokens, and neither Instafy nor a teammate sets `ANTHROPIC_BASE_URL` | The job has no envelope and no secrets (2.5). The child's environment is an allowlist (3.4). The credential guard (6). Project-scoped Claude settings stay out (3.3, 3.9). |
| The binary is never modified, and its sign-in methods are not restricted | Desktop and runtime only validate a path and run it (3.2, 4.1). `--bare` is never passed. Any authentication the person configured in Claude Code's own user settings still applies; a sign-in kept only in shell variables does not reach the turn (3.4). |
| A teammate's files cannot make the person's Claude Code run their code or leak private files | Partly. The pre-flight keeps project settings, hooks, MCP servers and out-of-folder imports out, and lane saves leave out `.claude/` (3.8). A teammate's words in a file Claude Code reads can still steer it within what it allows: it can copy untracked files such as `.env` into a reply or a saved file, which needs no allow rule, and run repository code through the person's own allow rules and hooks (1.2, 3.9). |

The rows above say where each limit holds. 1.2 lists the paths around limits 1-4 and 7 that remain, and how v1 treats them. Version 2 rewrites the first three rows (11.16).

### 1.2 What the design cannot prove

- **Who typed the message.** `metadata.input.kind = "person"` is a client claim (RC/job_trigger.rs:117-131).
  - The controller proves only two things: the request came from the person's own user session, and it came from none of Instafy's internal paths.
  - Any software holding that session could make the claim, including the person's scripts, Claude Code using their `instafy login` session, and Codex on the same computer (below).
  - While a lane turn runs, the one-turn fences refuse another, and no lane turn waits in a queue behind it; an ordinary message may still queue and runs on Codex afterwards (2.8, D9).
  - After a lane turn ends, a process it left behind or set up, such as a helper that escaped it or a launchd or cron entry, can post a lane-claimed message with the person's saved `instafy login` session. The gate admits it as theirs: a lane turn nobody typed (D9).
- **Whose Claude login it is.** Instafy cannot tell which Claude account is signed in under the OS account. The person's consent on Desktop, given per Instafy user, is their statement that the login is theirs (4.5).
- **Which client sent it.** The controller does not verify that the send came from Desktop. Offering the choice only in Desktop is a UX limit (D19).
- **A teammate's words in the folder.** A teammate's words in a file Claude Code reads, such as `AGENTS.md`, a README or a code comment, can steer the person's Claude Code within what it allows (3.9). Steered that way, it can put the person's untracked files in the folder, such as `.env`, into a reply everyone in the space reads or into a file the save publishes, and run repository code through the person's own allow rules or hooks. It can also write the person's auto memory for the folder, under `~/.claude/projects/<slug>/memory/`. Phase 0 showed such writes succeed in a lane turn without a prompt, while the same flags decline other writes outside the folder and under its `.claude/` (3.3), and every `init` names that memory folder as `memory_paths.auto` (items 11 and 14, B.2). Claude Code documents auto memory as loading at the start of every session whatever the setting sources are, and Phase 0's token counts fit that, so a teammate's words can outlast the turn and reach the person's later lane turns and their own terminal sessions there. The consent text says so (4.2).
- **Codex on the same computer.** Codex turns on the person's computer run with full access as their OS user (RA/codex.rs:13630-13632), unattended ones included: automations and goal wake-ups dispatch as the person's own jobs (RC/automations.rs:966-1017; RC/conversation_goals/mod.rs:367-372), and plan workers can run on their parent's runtime (RC/multi_agent_plan.rs:230-233). Such a turn can start the person's signed-in `claude` itself, with text Instafy wrote, in any form neither D22's exec-policy rule nor its command hook refuses (D22 lists them), or post a lane-claimed message with their saved `instafy login` session, which the gate admits once the target computer is idle (G7, D22).
- **Processes that escape on macOS.** Descendants are tracked by parent links every 50 ms, as the isolated worker polls (RA/isolated_tool_worker.rs:390, 406-407).
  - A process that double-forks out between two observations, such as a background command whose shell returns at once, escapes, because macOS has no subreaper (RA/isolated_tool_worker/process_tree.rs:10-19).
  - It keeps running after the turn, with the person's own privileges and nothing more (D27). When runtime-agent itself dies (a crash, or SIGKILL from Desktop's stop escalation), its ProcessTree dies with it. Desktop's group kill (3.6) reaches only processes still in the group, so every descendant that called setsid or setpgid survives, not only a double fork, unless `claude` stops it itself (below).
  - That includes every command Claude Code runs. Its Bash tool runs each command, in the foreground or the background, in a session and process group of its own, which the command's shell leads (Phase 0 item 9, B.2). Only `claude` and its own helpers stay in runtime-agent's group, so Desktop's group stop and its proof that the group is gone (3.6, 4.4) never cover a command. While runtime-agent lives, its tracker and Claude Code's own cleanup on SIGTERM stop them. After runtime-agent dies, only Claude Code's own cleanup on Desktop's group signals does; whether it stops its commands on SIGINT, which Desktop sends first, is untested, and a command it no longer tracks survives without Desktop's proof seeing it.
- **Claude Code's reach beyond the turn (open).** Every lane `init` in Phase 0 offered tools that reach past the turn: `ListAgents` and `SendMessage`, Claude Code's messaging between sessions; `RemoteTrigger` and `PushNotification`, which act on the person's Claude account and were missing from the signed-out run; and `CronCreate`, `ScheduleWakeup` and `Workflow`. Every `init` also named a messaging socket of that `claude` process (`messaging_socket_path`), the signed-out run's included, which `--strict-mcp-config` does not close (B.2).
  - By a reading of Claude Code 2.1.325's code, not a run: the socket accepts a prompt from another process of the same OS user and queues it in the session, where it takes one of two routes (below); `SendMessage` reaches the person's other sessions without asking; `RemoteTrigger` lists the person's routines and their runs without asking, while creating, changing or running one asks and is declined; and `CronCreate` asks for nothing. While Claude Code's durable scheduled tasks are on, as that code makes them by default (the check found them unavailable on the maintainer's Mac), a durable `CronCreate` writes the folder's `.claude/scheduled_tasks.json`, also without asking. The person's own Claude Code sessions in the folder then resume the job, with whatever words a steered turn gave it: like auto memory, a route that outlasts the turn.
  - The two routes of a queued prompt. Delivered mid-turn, after a tool step, it joins the person's own turn: no `init` or `result` marks it, so the reply rule of 3.6 cannot apply, and the reply, which everyone in the space reads as the person's, and the files the turn saves can follow its words. Run as a turn of its own, it prints an `init` and a `result` whose `origin.kind` is `peer`; that `result` does not become the reply unless its turn answers a held turn whose `result` could have been the reply (3.6), but the turn's steps stream with the person's and its edits are saved with the person's turn.
  - Instafy writes nothing to the socket, and nothing in the lane contains either route: 3.6 only keeps a `peer` turn's `result` from becoming the reply, and not when that turn answers a held turn whose `result` could have been the reply. A turn that a teammate's words steer can message, list or read what these tools reach, outside the supervised process tree.
  - Nobody sent or received a message in Phase 0. What the socket and these tools accept is checked by hand before phase 8 (B.4). The owner then either accepts these routes here, beside Codex on the same computer and processes that escape, which also reach the person's `claude` as their OS user, or restricts the tools as D8 would restrict `Agent`, which moves `--disallowedTools` off 3.3's never-passed list for those names.
- **Unverified Claude Code behaviour.** Flags and stream-json fields marked unverified are handled in three ways:
  - The version floor, 2.1.325, is the evidence that the documented flags exist, and a flag Claude Code does not know fails at startup, before the run. `--help` is read only for the bare-mode wording (3.2). A missing `init` field fails the turn (3.6).
  - Phase 0 and the live suite confirm what they do, on the versions they ran (sections 8 and 9). Phase 0 ran on 2.1.325, which has been the floor since 2026-11-19 (B.4). Any newer version also runs, unconfirmed: `verified: false` only adds a sentence to one failure message (2.10, 5.5).
  - Checks of the `init` event detect a flag that did not take effect, but they run after Claude Code has started. The pre-flight in 3.9 prevents that case by construction only for the project configuration it refuses. Project memory, such as the CLAUDE.md and `AGENTS.md` that Instafy seeds into every space (7.5), and untracked files below the folder's root are kept out only by the flags (3.9).

Decided by the owner on 2026-11-13 (D9, D22, D29). On 2026-11-19 the owner replaced the decisions on D9 and D29 with version 2's (11.1), and 11.16 says what this section becomes; the decision on D22 stands:
- v1 is for messages a person types.
- A lane turn that an agent, an automation or a script starts is a later feature, not a v1 risk to sign off. It will be offered only when Claude Code is signed in with an API key or through a cloud provider (`planSignIn: false`, 2.10), because Anthropic's terms do not let a product route automated requests through a person's Claude plan.
- v1 builds no per-send proof, so the claimed sends above that the person did not type still get through. The owner accepted that with this decision, in place of the written sign-off that earlier drafts asked for.
- Codex on the person's computer must not start `claude`. Two controls hold, both built and on for every Codex turn, and phase 8 requires both (D22, D-M):
  - D22's exec-policy rule refuses `claude` in any letter case, by name or by absolute path, as a command of its own or as a plain command of a shell script Codex can split.
  - Its command hook refuses, before each command, the direct launches the rule cannot see, which Codex checks as one shell command: a script with a redirection (`claude -p … 2>&1 | tail -n 80`), a substitution, a heredoc, a variable set before the name, a quoted name, or a word with a glob, `~` or `$` (`~/.local/bin/claude`, `$HOME/.local/bin/claude`); a `bash -c 'claude …'` nested in a script; and a shell the turn could write commands into later, which closes text a turn writes into a terminal session it opened.

  The indirect launches D22 names, the starts Codex's own configuration makes included, are the gap the owner accepted.
- A teammate's words steering the person's Claude Code within its own settings is how Claude Code behaves in any folder that others write to. It is documented, not gated: the consent dialog states it, and that everyone in the space reads the reply, in plain words (4.2).

Three options would narrow these risks: offering the lane only in spaces where only the sender can write, a per-send proof minted by Desktop's main process, and setting `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` for lane turns, which keeps a steered turn out of the person's auto memory but also hides their own notes from it. The third conflicts with AGENTS.md's rule that Instafy sets no `ANTHROPIC_*` or `CLAUDE_*` variable but the person's own `CLAUDE_CONFIG_DIR` (7.1), with 3.4's never-passed list and with the tests of the exact environment (8). Adopting it needs an owner decision that names it as a second exception in each of them, as D26 did for `CLAUDE_CONFIG_DIR`. A switch in the person's own Claude Code user settings, if Claude Code offers one, would reach lane turns with Instafy setting nothing, but it turns auto memory off in all their sessions, and Phase 0 did not check that it holds under `--setting-sources user`.

---

## 2. Controller

### 2.1 How a lane turn is marked

| Marker | Writer | Notes |
|---|---|---|
| An agent's provider, `user_agents.provider = 'claude-code'` with no credential (version 2, 11.3) | The agent's owner, through `POST /me/agents` or `PATCH /me/agents/:id` with `provider: "claude-code"`, only while the switch covers them (RC/ai_agents.rs) | Dispatch reads it when it resolves its targets (2.2), for every path that starts turns. Version 1's per-message claim, `metadata.turnEngine`, is gone; a client's copy means nothing. |
| Controller stamps `metadata.claudeCode: {"version": 1}`, `aiAccessMode: "claude-code"` and `managedAiUsed: false` | Dispatch only, for a Claude Code agent's target | Written to: run metadata (`insert_run_record` 1884-1893; `persist_run_ai_access_metadata` 2445-2451); the person's message (1895-1923); the job payload (RC/agent.rs:6322-6326); the reply, through `stamp_ai_access_mode_from_job_payload` (6369-6388), whose allowed set (6377) gains `"claude-code"`. In version 2 the person's message carries them only when every target is a Claude Code agent. A client-sent `claudeCode` is stripped at intake. It, `claudeCodeFailure` and `claudeCodeSkipped` are also stripped from recorded messages in `sanitize_client_recorded_message_metadata` (RC/conversations.rs:1284-1321), before that function's service-role early return at 1292. After that return, a message a member records, through `/messages/record` or a steer's send intent, which uses the same function, also loses the kind `claude_code_machine_stopped`, with `source`, `messageType` and `agent`, as it loses `runtime_alert`, `run_cancellation` and `change_undone`: only the controller writes a stopped turn's end (2.9). The service role keeps that kind, but never the stamp. |
| Column `agent_jobs.engine` | `enqueue_agent_job_record` only (RC/agent.rs:4728-4813), from the admission result | Every lease, sweep, refusal and loader reads the column, never payload metadata. Client metadata rides into queue entries and resends; a column cannot. |

The other ways to mark a lane job each fail:
- **A credential-less job.** "No credential and an AI intent" already means Instafy AI wherever the code checks for it: RC/dispatch.rs:2105-2108; RC/agent.rs:1200-1203 and 4926-4930; RC/runtime/limit_waits.rs:368-375; RC/upstream_pacing.rs:52-54.
- **A token-free credential row.** The kind CHECK and the NOT NULL ciphertext columns forbid it (MIG/20260000000012_user_credentials.sql:6).
- **`user_agents.provider`.** It is a per-agent setting, so it would reach automations, plans and evaluations. Unknown values also normalize to `openai` (RC/ai_agents.rs:278-291).

**Migrations.** These follow supabase/MIGRATIONS.md:
- Timestamps must be newer than every migration on `main` and end in an even digit (MIGRATIONS.md:6-8). The files below have the timestamps they landed with.
- Each file locks only `agent_jobs` (91-104).
- Validation runs in a migration of its own, so its scan holds SHARE UPDATE EXCLUSIVE rather than the first file's ACCESS EXCLUSIVE, as MIG/20261028140002 does for a CHECK (MIGRATIONS.md 129-134 states the same rule for foreign keys).
- The precedents are MIG/20261028140008_agent_device_grants.sql:46-55, MIG/20261028140002 and MIG/20261025145800.

```sql
-- supabase/migrations/20261113113600_agent_jobs_engine.sql
-- engine: what runs the job's turn when it is not the runtime's embedded engine.
-- Only dispatch writes it (claude_code_lane.rs), once, when it queues the job,
-- and never from a request body. Null: the runtime's embedded engine, as for
-- every job queued before this column. 'claude-code': its person's own signed-in
-- Claude Code on their own computer, for one turn they started
-- (docs/Local-Engine-Turns.md). Such a job holds no Instafy credential, no device
-- grant and no plan role, and records when its person sent it.
--
-- Its own file because it holds ACCESS EXCLUSIVE on agent_jobs (MIGRATIONS.md).
-- The column has no default, so nothing is rewritten, and the check is NOT VALID,
-- so nothing is scanned under that lock; the next migration validates it.
set local lock_timeout = '5s';

alter table public.agent_jobs
  add column engine text,
  add constraint agent_jobs_engine_check check (
    engine is null
    or (
      engine = 'claude-code'
      and credential_id is null
      and grant_ids is null
      and parent_job_id is null
      and plan_group_id is null
      and agent_role is null
      and trigger_received_at is not null
    )
  ) not valid;
```

```sql
-- supabase/migrations/20261113113602_validate_agent_jobs_engine_check.sql
-- Checks the rows that existed before 20261113113600 against the check it added
-- NOT VALID. Its own file because VALIDATE CONSTRAINT scans agent_jobs under
-- SHARE UPDATE EXCLUSIVE, which blocks no live read or write. Every earlier row
-- has a null engine.
set local lock_timeout = '5s';

alter table public.agent_jobs
  validate constraint agent_jobs_engine_check;
```

```sql
-- supabase/migrations/20261113113604_agent_jobs_one_active_claude_code_turn_idx.sql
-- At most one Claude Code turn per person that is running or may still start,
-- across all spaces: a running turn cannot start another through its person's
-- own session, and two concurrent sends cannot both be admitted. A queued turn
-- whose lease ended (lease_attempts > 0) can never start again and is left out.
-- Its own file: the build holds SHARE on agent_jobs alone, as
-- 20261025145800_agent_jobs_early_checkpoint_recovery_idx.sql did.
set local lock_timeout = '5s';

create unique index agent_jobs_one_active_claude_code_turn_idx
  on public.agent_jobs ((payload ->> 'user_id'))
  where engine = 'claude-code'
    and (status = 'leased' or (status = 'queued' and lease_attempts = 0));
```

```sql
-- supabase/migrations/20261113212156_agent_jobs_stopped_claude_code_turn_recovery_idx.sql
-- The idle sweep finishes a local-engine turn (docs/Local-Engine-Turns.md) whose
-- runtime stop failed its job but whose own end was never written: it reads
-- only failed engine jobs that ended recently, oldest first. Ordinary jobs have
-- a null engine and are not in this index.
-- Its own file: the build holds SHARE on agent_jobs alone, as
-- 20261112084100_agent_jobs_lost_final_checkpoint_recovery_idx.sql did.
set local lock_timeout = '5s';

create index agent_jobs_stopped_claude_code_turn_recovery_idx
  on public.agent_jobs (completed_at, id)
  where engine is not null
    and status = 'failed';
```

Notes:
- `target_runtime_id` is deliberately left out of the CHECK. Its foreign key is `on delete set null` (MIG/20260000000017_agent_runtime_preferences.sql:27), so including it would make runtime deletes fail. The lease clause (2.4) enforces the pin instead.
- The insert always satisfies the CHECK, for these reasons:
  - Dispatch passes `credential_id = None` for lane jobs (2.3).
  - `grant_ids` is written through `nullif(..., '{}')`.
  - `trigger_received_at` is `coalesce($15, now())` (RC/agent.rs:4784).
  - The hierarchy columns come from plan metadata, which a lane payload never has.
- `payload.user_id` comes only from the request context (RC/agent.rs:6267-6272).

### 2.2 The dispatch gate

As built for version 2 (11.6). Every job-creating path goes through `process_dispatch_prompt_timed` (RC/dispatch.rs): HTTP sends, queue drains, automations, goal wake-ups, hand-backs and plan workers. Each resolves its targets against the agents of its own person (`resolve_agent_targets`), and a target is a Claude Code agent when that agent's provider is `claude-code` and it has no credential. For an AI intent, each such target passes `claude_code_lane::check_target` right after `plain_turn` is computed and before device grants, so a refusal writes no prompt, run, message or job and burns no credit:

- **L1. The switch covers the agent's owner.** `config.claude_code_lane.allow(owner)`, parsed exactly like `DeviceGrantUsers`: unset or empty means nobody, `*` everyone, otherwise a list of ids, and a malformed value nobody. Otherwise 403 `claude_code_turn_not_allowed`.
- **L2. The owner rule.** The dispatch has a person (`context.user_id`) and the target a saved agent id; resolution made it that person's own. Otherwise 422 `claude_code_turn_unsupported`, reason `no_owner`. A send an agent's job token makes (`delegating_job_id`) is refused earlier, before the busy chat's check, with the reason `delegated` (11.5).
- **L3. A turn Claude Code can take**, read on the words this target's job gets, its own part of a message to several agents included. Otherwise 422 `claude_code_turn_unsupported`, with the reason `browser` (a strict browser target, a Personal or Shared Browser request, a `browserTransport`), `team_plan` (the `multi_agent_plan` intent, a plan seed or `multiAgentPlan` metadata), `attachments`, `instafy_feature` (another AI intent, `tool_limits`, `repo`, `requested_preview`, an internal or space review), `execution_mode` (anything but `apply` and `plan_only`), `empty`, `too_long` (over `CLAUDE_CODE_LANE_MAX_PROMPT_CHARS`, 100 000 characters) or `command` (text that starts with `/` once leading whitespace is removed). Once the turn's write scopes are planned, a Claude Code target whose scope is neither the whole space (`unscoped`) nor `read_only` is refused too, with the reason `write_scope`: part of the space's files, or writes coordinated with other agents writing at once, which Claude Code cannot be held to. A `read_only` scope runs the turn read-only (11.12).

A terminal command is no AI turn: its targets run as for any agent. Nothing asks who typed the turn, when, or from which client; a resend, a queued message, an automation's run, a goal's wake-up and an evaluation pass as a typed message does. When every target is a Claude Code agent, dispatch drops the runtime the request named and does not prefer one, ensures no runtime of the space, stamps the person's message and prompt (2.1), and sends no runtime alert: the jobs wait for their person's own computer (2.4).

The lane's other refusals, outside the gate, follow D-G: 403 `claude_code_turn_takes_no_secrets` and `claude_code_turn_has_no_job_token` (2.5), 403 `claude_code_turn_starts_no_turns` (2.6), 409 `claude_code_turn_takes_no_input` (2.8) and 403 `claude_code_turn_has_no_proxy` (2.9). A team plan whose workers name a Claude Code agent is refused when it is made, by the same 422, and its planning turn ends with that refusal's text (RC/multi_agent_plan.rs).

**Ambient evaluations.** In a group chat, an un-addressed message is dispatched to its sender's agents as evaluations (RC/dispatch.rs `should_enforce_ambient_group_participation`). A Claude Code target's evaluation runs only when one of its person's computers could take it now (`claude_code_lane::a_computer_is_ready`, the lease clause's runtime conditions plus `runtime_not_dispatch_ready_detail`). Otherwise its run is closed as `canceled`, with `metadata.claudeCodeSkipped: {"reason": "computer_away"}` and no job, as a managed participant on a private runtime is skipped, and the agent sits the message out (11.7).

### 2.3 What admission changes in the rest of dispatch

Each change applies to a Claude Code agent's target (`AgentTarget.claude_code`), so a dispatch to such an agent and to others at once runs the others as it would without it (11.6).

| Site | Change |
|---|---|
| Target resolution (`resolve_agent_targets`) | The target takes no credential, not even its person's default one, and no runtime pin. |
| Device grants | Only a single target that is not a Claude Code agent can hold them. |
| Runtime choice | When every target is one, the request's runtime is dropped, `prefer_runtime` is false and no preference fallback, runtime record or runtime alert happens. |
| Platform lane | `platform_lane_ai_dispatch` counts only targets with no credential that are not Claude Code agents, so a lane target has no unpin, private-runtime refusal, managed gate, reserve or daily count. `split_run_ids_by_credential` leaves lane runs out of both of its lists. |
| Access stamp | A lane target's run carries the stamps of 2.1 from its insert, and its `aiAccessMode` is persisted as `claude-code`; the person's message and prompt carry them when every target is a Claude Code agent. |
| Prompt segment | Applied as for any target: a message to several agents gives each its part (11.10). |
| Worker continuation and Codex resume | Not called. The lane loader is used instead (2.7). |
| Job target | `target_runtime_id` and `queued_runtime_id` are both null: the job waits for its person's computer (2.4). |
| Enqueue | Passes `engine` (the per-target request's `claude_code_lane` marker) and `credential_id = None`. |
| Platform job record | Never written for a lane job, so no `ai_usage_jobs` row exists. |
| Payload (RC/agent.rs `build_agent_job_payload`) | The delivered text is built as for any engine, an evaluation's preamble included. The metadata is the lane's allowlist (2.5), the top-level `executionMode` is `shared_write`, or `shared_read` for `plan_only`, and `plan_seed`, `tool_limits`, `repo` and `bootstrap` are never present. |

### 2.4 Leasing rules

These rules change `lease_next_agent_job` (RC/agent.rs:4816-5376), `agent_lease` (940-1378) and `attach_controller_tokens` (1869-1941). Rule 1 also changes the idle poll and the run-once sweep, and rule 6 changes the wire types.

Version 2 replaced rules 1, 2 and 7 (11.7); rules 3-6 stand.

1. **Lease once, whenever it starts.** (Version 2.) `run_once_job_cannot_start!` keeps a lane job whose lease ended (`lease_attempts > 0`) from ever being leased again, and the sweep fails it as `run_once_interrupted`. The 60 s window now binds only device-grant jobs: a lane job that never started waits, however long. Version 1's text follows.
   - `granted_job_cannot_start!` (RC/device_grants.rs:57-68) becomes `run_once_job_cannot_start!`, covering `(grant_ids is not null or engine is not null)`.
   - It keeps the 60 s window (`GRANTED_TURN_START_WITHIN_SECONDS`, :51), measured from `trigger_received_at`.
   - The lease (RC/agent.rs:4900), the idle poll (1483) and the sweep (RC/runtime/sweeps.rs:1234) all use it.
2. **Attested owner, attested capability, one running turn per person.** (Version 2.) A lane job has no pin. The clause holds it to a runtime in its project that is private, attested as owned by `payload.user_id`, with `claudeCode` version 1 ready, while no other lane job of that person is leased; the candidate clause takes such an unpinned lane job whatever else the runtime takes, and `agent_jobs_one_running_claude_code_turn_idx` refuses a second lease two computers race for (that poll fails, and the runtime polls again). Version 1's clause, with its exact pin, was:
   ```sql
   and (aj.engine is null or (
         aj.target_runtime_id = $2
     and exists (select 1 from runtimes lane_runtime
                  where lane_runtime.id = $2 and lane_runtime.project_id = $1
                    and lane_runtime.capabilities #>> '{_instafySelfHostedAccess,mode}' = 'private'
                    and lane_runtime.capabilities #>> '{_instafySelfHostedAccess,ownerUserId}'
                          = aj.payload #>> '{user_id}'
                    and lane_runtime.capabilities #> '{claudeCode,version}' = '1'::jsonb
                    and lane_runtime.capabilities #> '{claudeCode,ready}' = 'true'::jsonb)))
   ```
   Hosted runtimes have no owner filter (5006-5024 applies only to private ones), so this clause is what keeps them out. The existing owner filter still applies on top.
3. **Not a platform job.** The exclusion at 4926-4930 gains `and aj.engine is null`.
4. **Never batched.**
   - A lane job has no plan group, so the batch ends after it (1214-1230), and no batch continuation can match it (5055-5062).
   - An explicit `break` when `job.engine` is set makes this independent of those rules.
5. **The lease adds nothing else.**
   - No proxy envelope: `job.proxy = None` (1177-1195).
   - No metering bind: `platform_job` gains `&& job.engine.is_none()` (1200-1203).
   - No model-facing controller token: `attach_controller_tokens` skips `mint_job_controller_token` (1886-1904) and keeps the internal workspace token (1906-1926, minted at 2022-2070).
   - No conversation history (5252-5260), hand-back keys, skill openers, preview pages or attachment URLs.
6. **Wire format.**
   - `AgentJob` (190-240) gains `engine` and serializes it.
   - RA's `LeaseJob` (RA/controller.rs:176-218) gains `#[serde(default)] engine: Option<String>`.
   - An older runtime that ignores the field never receives a lane job, because it never advertises the capability.
7. **The lane job first.** (Removed in version 2: with no start window, its order is priority and age, as for any job.) The candidates were ordered by whether they are pinned to the leasing runtime, then `(engine is not null) desc`, then priority and age. A job another dispatch queued for the computer just as the turn was admitted (G7) therefore never uses up the turn's minute. Only the pinned runtime leases a lane job, so no other runtime's order changes, and neither does any order among other jobs.

### 2.5 What the job carries and does not carry

**It carries:**
- the job, project, run, prompt, session and conversation ids, `intent: "feature"`, `engine: "claude-code"` and `lease_attempts: 1`;
- the payload built by `build_agent_job_payload` (RC/agent.rs:6248-6361):
  - `user_id`, the sender (6267-6272);
  - `prompt_text`, the recorded message, verbatim;
  - `metadata`: only the controller-stamped `agent`, `writeScope` (G5's `unscoped` scope, RC/dispatch.rs:2506-2509), `claudeCode`, `aiAccessMode`, `managedAiUsed` (false), `conversationVisibility` and `runtimePreference`, plus the client's `input` and `writeIntent`. Dispatch stamps `runtimePreference` for the chosen runtime (RC/dispatch.rs:2065-2074), and `merge_runtime_preference_from_job_payload` copies it onto the reply (RC/agent.rs:6390-6403). Today `build_agent_job_payload` copies the whole request metadata (RC/agent.rs:6322-6326), client keys included, such as a client-chosen `userId` (RC/dispatch.rs:1107-1111), so it gains this allowlist for lane jobs;
  - the top-level `executionMode`, the workspace mode every write job carries, which for a lane job is always `shared_write`, whatever the client's metadata asked for. It is not the execution mode: the runtime reads that only from `metadata.execution_mode` (3.9). A test pins the payload's whole top-level key set, and runtime-contracts records one such payload (`laneJobPayload` in `claude_code_lane_fixtures.json`), which the controller's builder and the runtime's `LaneJob::of` are both tested against (8);
  - `provider_conversation_state`, when 2.7 finds a lane session;
- the internal workspace token, with scopes `workspace.lease.write` and `origin.token.mint` (RC/agent.rs:2043-2046) and a TTL of at least 1 h (2054). It is minted once, at lease (1263), and never renewed; the end-of-turn save needs it, which is what bounds the turn's wall clock (3.6). Its mutations revalidate the live job and the person's role (2050-2053). runtime-agent verifies it and never exports it (RA/jobs/mod.rs:7360-7362, 6343-6425).

**It does not carry:**
- **A proxy envelope or metering bind.**
- **A `controller_token`.**
  - That means no `prompt.execute`, which every job-token collaboration route requires (RC/active_job_auth.rs:17), and no `fs.write` or `git.token.mint.job` (RC/agent.rs:1943-1958, 1984-1991).
  - So the routes that start turns (RC/conversations.rs:2869-2945) or create automations (RC/automations.rs:1767-1786) cannot act for a lane job.
  - `authorize_active_job` (RC/active_job_auth.rs:202-300) also refuses any token whose job is a lane job, with 403 `claude_code_turn_has_no_job_token` (add `j.engine` to the select at 239-266).
- **Project secrets.**
  - `agent_secrets` (RC/secrets.rs:1189) answers 403 `claude_code_turn_takes_no_secrets` directly after its lease checks (1246-1258).
  - That also withholds the Codex model settings (1340-1362), `maxNativeSubagents` (1262-1271) and the research budget token (1286-1300).
- **Grants, a grant token or a credential id.** The CHECK forbids them.
- **History, hand-back keys, skill openers, preview pages, attachment URLs, `plan_seed`, `tool_limits` or `repo`.**

### 2.6 Completion

In `agent_complete` (RC/agent.rs:3244), for a job whose `engine` is set:

- **Only the runtime that leased it.** Only the runtime that leased a lane job can complete it or post messages to it. This is now every job's rule ([Self-hosted runtime security](Self-Hosted-Runtime-Security.md)), and lane jobs have no rule of their own: the completion and message routes refuse a token that names no runtime, which a write member can mint, with 401 whatever `STRICT_MODE` says, and match a job only while it is `leased` and its `leased_by_runtime_id` is the caller's runtime. Another runtime gets the existing 404 (403 with `STRICT_MODE` on), and nothing is written. A queued lane job therefore ends only through the sweeps, a stop of its runtime or a cancel.
- **Provider.** Stored as `claude-code` whatever the runtime reports (3693). A job without an engine that reports `claude-code` stores no provider id, and the controller logs it.
- **Conversation state (3697-3704).** Only the lane shapes are kept:
  - `{"provider": "claude-code", "version": 1, "sessionId": "<uuid>", "runtimeId": "<uuid>"}`;
  - the reset shape `{"provider": "claude-code", "version": 1, "reset": true}`.

  Anything else is dropped. A Codex job's state that names `claude-code` is also dropped. Codex writes its own `provider` key (RA/codex.rs:3679) and never checks it on resume, so the controller is where engines are kept apart.
- **No credit charge.**
  - No reserve exists, because the platform lane is off.
  - The usage block (3772-3825) is skipped for lane jobs, so `usage_to_reconcile` stays `None` whatever the artifacts hold.
  - A forged `codex/run-log`, the only artifact `extract_turn_usage_from_artifacts` reads (4470-4508), therefore bills nothing. The completion drops `codex/run-log` artifacts from lane jobs.
- **Usage display.** The runtime attaches a `claude-code/usage` artifact with the model from `init` and the input, cache-creation, cache-read and output tokens, each summed over the turn's top-level results: Claude Code 2.1.325 reports `usage` for each result on its own, and a turn whose background work started a follow-up turn has more than one (3.6; Phase 0 item 5, B.2).
  - The controller writes the Details-only usage row in place of `codex_turn_usage`. Its details kind is `claude_code_turn_usage`, it is marked `billed: false`, and it reads "Claude Code reported: input N, cached M, output K". N counts every input token, cache writes and reads included, as a Codex row's input includes its cached tokens, and M counts the cache reads. The row keeps the model and the four raw counts.
  - There is no dollar figure. The runtime keeps none of Claude Code's API-price estimates, which are not what a plan costs: the usage artifact holds only token counts, and the run log drops every key whose name contains `cost`, in any letter case, at any depth and from every line it keeps, such as `total_cost_usd`, and drops whole each result's `model_usage_since_last_result`, where 2.1.325 puts a second estimate (3.6).
- **Failure code.**
  - The runtime fails a lane job with a `claude-code/failure` artifact `{code}` (RA/agent.rs:1648-1666 already sends failure artifacts). The runtime classifies the code from Claude Code's structured stream fields first, and from result text only as a fallback. An `assistant` message whose `error` is `authentication_failed` gives `not_signed_in`. A `rate_limit_event` whose `rate_limit_info.status` is `rejected` gives `plan_limit`, with `resetsAt` as the reset time; its `errorCode` `credits_required` means a claude.ai plan's included usage is used up. An `error` of `rate_limit` or `billing_error` without such an event can come from an API key or cloud account the person configured (3.4), so its message does not name their Claude plan.
  - The controller checks the code against the runtime's codes, the rows of 5.5's table above `claude_code_turn_not_allowed`, and copies it onto the failure message as `claudeCodeFailure`, beside its own stamps (`claudeCode`, `aiAccessMode` and `managedAiUsed: false`), as every writer of a lane failure message does (`stamp_failure`, 5.5). A code outside the list is left off, and Studio words that failure as one with no code.
  - The lists are named once, in runtime-contracts (`claude_code_lane`): the six not-ready reasons of 3.2 (11.11 adds `plan_limit`), these 15 runtime codes (11.9 removes `session_unavailable`), and the three codes only the controller writes (`claude_code_machine_stopped`, `start_by_passed`, `run_once_interrupted`). Its fixture, `claude_code_lane_fixtures.json`, holds the same lists, and the controller's, the runtime's and Studio's tests compare their own copies with it (8).
- **Upstream pacing.** `record_job_end` (RC/upstream_pacing.rs:343, called at RC/agent.rs:4102) returns at once for an engine job. Otherwise a credential-less lane job counts as the platform upstream (`upstream_key_sql`, 52-54), and a Claude plan limit that reads like a rate limit would hold the space's plan agents (395-470).
- **Agent messages.**
  - `agent_message` (RC/agent.rs:2280-2556) refuses plan, user-input-request and hand-back metadata from a lane job with 403 `claude_code_turn_starts_no_turns` (D-G), before anything is written.
  - `ensure_parent_job_allows_multi_agent_plan` (RC/multi_agent_plan.rs:316-335) refuses a lane parent, beside its browser-bound refusal. Today it takes only the job payload, so its caller (143) reads the job's `engine` column by `job_id` and passes it in.
- **Queue.** The send-queue drain after completion (RC/agent.rs:4008) runs queued messages as ordinary turns. No queue entry can hold the claim (2.9).

### 2.7 Resume

Version 2 resumes a session on any computer that holds it, and starts a new one in the same turn on a miss (11.9).

**The lane loader.** `claude_code_lane::load_session(tx, project, conversation, person, agent_id)` returns `proxy_metadata->'conversation'` of the latest job that has a lane-shaped state (jobs without one are skipped, as the Codex loader skips them) and that:
- has `engine = 'claude-code'`;
- is in the same conversation, for the same agent;
- belongs to the same person (`payload.user_id`), whichever of their computers ran it (version 2; version 1 also required the same runtime);
- saved a conversation state: `proxy_metadata->'conversation'` is neither SQL null nor JSON null, as in the Codex loader (RC/dispatch.rs:5526-5527). Every completion writes that key, as JSON null when it keeps no state (RC/agent.rs:6055-6062), and a job with no completion, such as a stopped turn or one a sweep or runtime stop failed, keeps the column default `{}` (MIG/20260000000000_full_schema.sql:345). Without this condition, either kind of job would hide the last saved state.

If that latest state is the reset shape, the loader returns nothing and the next turn starts fresh.

**The Codex loader.** `load_provider_conversation_state_for_job` (RC/dispatch.rs:5501-5564) gains `and j.engine is null`. It could not return lane state anyway: a credential-less job matches only through an `ai_usage_jobs` row (5530-5537), and lane jobs have none. The column makes this explicit.

Each engine resumes only its own state. Codex still sees the lane's replies as ordinary chat history at its own lease.

**What the runtime passes.** runtime-agent passes `--resume <sessionId>` whenever the state's `sessionId` parses as a UUID, whichever registration its `runtimeId` names (11.9). Otherwise it starts a new session. Claude Code's session stays in the person's own data on the computer that ran it; Instafy keeps only its id, and the saved state keeps the `runtimeId` of the registration that saved it, for Details.

**A resume miss.** `claude` reports a session it does not have, because another computer holds it or the person removed it, before its `system/init` event. Phase 0 item 7 recorded the shape on 2.1.325: before any `init`, a top-level error `result` whose `errors` name the missing session, then exit 1 (B.2). That `result` ends the first `claude`'s turn, and the runtime's SIGTERM at it races `claude`'s own exit, so the runtime recognizes the miss from that structured `result`, whatever the exit status. A non-zero exit before `init` with the same error only on stderr still counts, for a version that reports it only there. Other startup exits, such as Claude Code refusing `--mcp-config` and `--strict-mcp-config` on a machine with a `managed-mcp.json`, fail with their own code. After a miss (11.9, D41):
- That `claude` ran nothing, as long as it shows so: at most one `result` came, it says no turn ran (`num_turns` absent or 0), and nothing came after it; otherwise the turn fails as that `result` says. The grant's checks then run again, as before every spawn (3.2), on the binary the turn's probe vetted: when they fail, or the binary changed, the turn fails with that, and nothing starts again. Then the runtime asks the controller whether the turn still holds its lease, as before any spawn (3.1, step 6), and starts `claude` once more in the same turn: the same command without `--resume`, the same prompt on stdin. The turn runs on it, in a new session, as any turn does, and the state saved afterwards is the new session's. The run log keeps the miss's `result` and a line `instafy.started_without_the_missing_session`.
- That second start is the only one a turn makes. A Stop heard before it starts nothing more, and a second `claude` that fails fails the turn with its own code. Nothing resets the stored session: a turn that fails after a miss saves no state, so the next turn tries the stored session again, which the computer that holds it can resume. `session_unavailable` is gone.

**After a Stop.** A stopped turn sends no completion (RA/agent_executor.rs:272-282), so it saves no state: the stored session id changes only when a turn completes. The lane never passes `--fork-session` (3.3), so `--resume` reuses the stored session id and a resumed turn writes into that session. A stopped turn's partial work therefore stays in it, and the next turn continues from it, as it would in the person's own terminal after an interrupt. A stopped turn that started a new session stores no id, so the next turn starts a new session too.

### 2.8 Stop and steer

**Stop** is unchanged. Any member with write access can stop a lane turn through the conversation stop, interrupt and job-cancel routes (RC/conversations.rs:515-536).
1. The cancel reaches runtime-agent at the next one-second heartbeat (RA/agent.rs:117-193, 162-171).
2. runtime-agent stops `claude` (3.6) and sends the stopped-turn report.
3. Stopping starts nothing.

**Steer** is refused for everyone, the author included. Nothing Instafy runs can deliver words into a running `claude -p`; Claude Code's own messaging socket is the open route in 1.2.
- In `apply_steer_send_intent`, before the active-job query (RC/send_intents.rs:672-699), a steer whose `expectedActiveJobId` names a job with `engine` set answers 409 `claude_code_turn_takes_no_input`, reason `steer` (D-G). As built, that lookup is scoped to the conversation's space and chat, so a job id from elsewhere falls through to the existing `active_job_conflict`.
- The refusal must come before that query. The query takes only jobs whose runtime is polling for input (`active_input_ready_*`, 691-693), and a lane job starts no `JobInputTask`. A check at 757-779 would never run, and the steer would answer 409 `active_job_conflict` (728) instead.
- runtime-agent also starts no `JobInputTask` for a lane job (RA/agent.rs:1476-1505).
- Queueing an ordinary message behind the turn still works. It runs on Codex afterwards.

### 2.9 Paths that must refuse or skip lane jobs

| Path | What it does today | Rule for lane jobs |
|---|---|---|
| Runtime-stop requeue, `resolve_jobs_for_unavailable_runtime` (RC/runtime/stop.rs:2457-2521) | Requeues non-browser jobs with `target_runtime_id = null` | The requeue gains `and engine is null`. A new `fail_claude_code_jobs_for_unavailable_runtime`, beside `fail_browser_jobs_for_unavailable_runtime` (2342), fails the lane job the runtime leased as `claude_code_machine_stopped`; in version 2 waiting lane jobs have no pin and keep waiting. The stop holds the runtime row `for update`, and dispatch locks a chat before a runtime, so the stop's transaction fails only the job. Once it commits, a short transaction of its own locks the turn's chat, fails the run and writes its Home row if the run is still unfinished, then records the failure message (2.6, 5.5); the message event, push and `run.completed` are published only for what that write recorded. That write is tried up to 3 times, and a turn whose failure message is already there gets nothing twice. Only the controller's own message counts as already there: one with no author, on the turn's run, with the `claudeCode` stamp. A message anyone records with the turn's `jobId` and kind `claude_code_machine_stopped` never does, so it cannot make that write, or the sweep step below, skip the turn and leave its run unfinished (2.1). A step in the 10 s sweep writes the same for a turn whose own write never committed, from 60 s to 24 h after the stop, 32 a tick, the oldest first, through `agent_jobs_stopped_claude_code_turn_recovery_idx` (2.1); it runs only while the switch names someone (2.11). A stop now ends a Personal or Shared Browser turn the same way: `fail_browser_jobs_for_unavailable_runtime` fails only its job, and `record_failed_browser_turn` (RC/runtime/stop.rs:2951-3076) ends its run once the stop has committed, under the chat's lock, and gives back a reserve the turn left nothing for. Its receipt is that run update itself, since only the service role writes runs, and it writes no message or Home row. Its sweep step, `repair_stopped_browser_turns` (RC/runtime/sweeps.rs:1852), has the same bounds and always runs. |
| Expired-lease requeue (RC/runtime/status.rs:1690-1716) | Requeues the job and keeps its pin | Unchanged, but it runs only from the idle sweep for a space this controller process holds as idle in memory (RC/runtime/sweeps.rs:206-214), or on a client's idle signal (RC/runtime/status.rs:614-622). A new step in the 10 s sweep fails any leased lane job whose lease has expired, whatever the space's activity, as `run_once_interrupted`. The heartbeat refuses to renew an expired lane lease. A requeued job has `lease_attempts > 0`, so it is never leased again. |
| Run-once sweep, `fail_jobs_that_can_no_longer_start` (RC/runtime/sweeps.rs:1211-1275) | Fails device-grant jobs | Covers a lane job whose lease ended, through the macro, as `run_once_interrupted`. In version 2 a lane job that never started waits, so it is never `start_by_passed`. |
| Stranded-platform sweep (RC/runtime/sweeps.rs:1084-1087 select, 1166-1169 update) | Tests `credential_id is null` inline | Both queries gain `and aj.engine is null`. These two do not call `job_is_platform_ai`. Without the change, a lane job queued for longer than `STRANDED_PLATFORM_JOB_GRACE_SECONDS` (30 s, :147) is failed with the managed-AI refusal. |
| Limit waits, `job_is_platform_ai` (RC/runtime/limit_waits.rs:368-375) | Credential-less AI job | Gains `and {j}.engine is null`. |
| Short rate-limit requeue, `retry_wait` (RC/turn_rate_limit_retry.rs:86-115) | Skips grant and browser jobs | Returns `None` for engine jobs. |
| Upstream pacing (RC/upstream_pacing.rs:343-470) | Paces the platform upstream | Skipped (2.6). |
| Proxy-token renewal (RC/agent/proxy_token.rs:11-112) | Mints an envelope for any leased job, and a metering bind for credential-less ones (102-112) | 403 `claude_code_turn_has_no_proxy`. |
| `/agent/secrets`, `authorize_active_job` | Serve any leased job | Refused (2.5). |
| Dispatch-time unpin and post-commit alert | Unpin from runtimes that are not ready | Never (2.3). |
| Codex replays and retry passes (RA/codex.rs:6632-6638; the retry block of `run_apply_job_observed`, RA/jobs/mod.rs:8929 onward) | Re-run failed Codex turns | Never reached (3.1). |
| Plans (RC/agent.rs:2531-2551; RC/multi_agent_plan.rs:316-335) | A running job may author one | A lane job authors none (2.6). A plan that names a Claude Code agent as a worker is refused when it is made (L3, `team_plan`). |
| Automations: dispatch (RC/automations.rs `execute_automation_once`) | Picks or launches a runtime, then dispatches | Version 2: a run whose every agent is a Claude Code agent picks no runtime, and becomes a lane job like any other turn of that agent. While its thread holds a lane job that still waits, a due run is skipped quietly and its next run scheduled (11.7). |
| Ambient evaluations (RC/dispatch.rs:1515-1660) | Rewrite a group send into an evaluation | Version 2: a Claude Code agent's evaluation runs when one of its person's computers could take it now, and is skipped otherwise (2.2). |
| Goal binding and wake-ups (RC/conversation_goals/mod.rs:62-149) | Bind a goal; wake-ups dispatch without a trigger | Version 2: bound as for any turn; a wake-up of a Claude Code agent is a lane turn, and it needs the chat idle (`expected_lane_idle`), so it never piles up behind one that waits. |
| Hand-backs (RC/browser_hand_back.rs:1520-1530) | Dispatch a continuation | A browser turn's; a Claude Code agent never takes one (L3, `browser`). |
| Send queue: `prepare_queue_message` (RC/send_queue.rs:359), used by enqueue (434; the HTTP route calls it at 572) and by edit restoration (1008) | Accepts any prompt body | Version 2: unchanged. A message to a busy Claude Code agent queues and drains as for any agent, under the authority of the person who queued it. |
| Steer | Any member may steer most turns | Refused (2.8). |

### 2.10 Capability attestation and runtime status

**Runtime token.**
- `RuntimeTokenRequest` (RC/runtime/token.rs:351-364) gains `localEngine: Option<String>`.
- `normalize_runtime_token_scopes` (106-143) adds a new scope, `claude_code.turns`, only for `localEngine: "claude-code"`, only when `claude_code_lane.allow(subject)` holds, and only for a person's own session (`require_user_session`, RC/auth.rs:82-91). The service role may name any subject (RC/runtime/token.rs:313-323), so it never gets the scope.
- The scope joins `RUNTIME_TOKEN_ALLOWED_SCOPES` (61-76). Like `personal_browser.control` (131-139), it cannot be requested without its flag.
- Desktop sends the flag only for a person who consented (4.3).
- Registration renewal carries the scope forward, as it does the Personal Browser scope (RC/runtime/register.rs:1004-1007).

**Registration.** `attest_runtime_capabilities` (register.rs:334-383) always removes a runtime-reported `claudeCode`. It writes back a rebuilt value only when all of these hold:
- the token holds the scope;
- the runtime is private self-hosted;
- its attested owner (403-437) is a person, not the service runtime user (`runtime_token_subject_is_controller_service`, 439);
- as built, it is not a Personal Browser runtime. G6 refuses one anyway, and 3.2 never reports the capability there, so attesting it would only make status offer a lane that dispatch refuses. Renewal then carries `claude_code.turns` forward only when the capability was attested.

The rebuilt value keeps only `version` (which must be 1), `ready` (a bool), `reason` (from the list in 3.2), `cli` (a semver), `verified` (a bool that says whether `cli` is at most `CLAUDE_CODE_LANE_VERIFIED_THROUGH`, 8), `planSignIn` (a bool that says whether the probe found a Claude plan sign-in, 3.2) and `partialMessages` (a bool).

**Status.** RC/runtime/status.rs passes `claudeCode: {ready, reason, cli, verified, planSignIn}` beside `skill_packs` (1231; `skill_packs_from_capabilities` at 177-190). Only the runtime's owner sees it in the space's status route, because private rows are filtered to their owner (`self_hosted_runtime_is_accessible_to_user`, 1146-1154), and only when the switch covers the viewer. Two callers skip that filter and see every private row: a service-role caller of the route (787), and the operator support snapshot, which calls the shared loader through `load_runtime_status_response` with no viewer (806-812, used at RC/operator_admin.rs:323). As built, ownership is checked on each row, and the viewer must be a person's own interactive session, so those two callers list the private rows as before but without `claudeCode`. The response also carries `claudeCodeLane: true` when the switch covers the viewer. Studio needs it, because before setup no runtime has `claudeCode`, whether the switch covers the person or not (5.1).

**What attestation proves.** It proves that the person's own session asked for a lane-capable token for this runtime, and that the switch allows it. It does not prove that Desktop made the request. The lease clause (2.4) and the runtime's own check (3.9) are what bind each job to the consenting person.

### 2.11 Configuration, deploy order, rollback

- **Default.** `CLAUDE_CODE_LANE_USER_IDS` is empty, which means nobody.
- **Deploy order.**
  1. Migrations.
  2. The controller, with the switch empty.
  3. runtime-agent, Desktop and Studio.
  4. The switch, for internal user ids, only once the release prerequisite is recorded: Instafy has accepted Anthropic's Commercial Terms or has another agreement with Anthropic. Anthropic's terms make no exception for internal users. Phase 8 lists the other gates.
  5. Wider.
- **Keep the switch empty until the previous controller pool is retired** and no load balancer still sends it requests. An older controller ignores `engine`: its runtime-stop requeue would unpin a lane job, and its lease would hand that job to a hosted runtime as an Instafy AI job. Device grants follow the same rule (docs/Architecture.md:317-322).
- **Rollback.** Empty the switch. In version 2 a queued lane job waits for its person's computer with no start window, so cancel the queued jobs with `engine = 'claude-code'`, then wait until no such job is leased, or fail the leased ones the way the runtime-stop path does (2.9). A leased one keeps its lease for as long as its turn runs, because the runtime heartbeats every second and each heartbeat extends it (RA/agent.rs:121; RC/agent.rs:2186-2199). So the wait can last one whole turn, whose wall clock is at most 3000 s (3.6). Then roll back. The column, the CHECK and the indexes are additive; leave them in place. Since 11.19 one exception holds: `20261122140008` drops the per-person running index that a controller from before 11.19 relies on, so the switch stays empty across that deploy, until every controller leases by login, and across any rollback to such a controller. A lane job such a controller leased has no login, and a current controller counts it as holding all of its person's logins until it ends.
  - Once the switch is empty, the sweep step that writes the end of a turn whose stop could not write it (2.9) no longer runs, so such a turn's run stays unfinished.
  - A controller from before the lane stores the `claudeCode` a runtime reports about itself as it is, unattested, and it stays until that runtime registers again with a current controller. Such a controller strips only the controller-owned capability keys it knows, so no choice of key name prevents this (D-D). When the release is deployed again, keep the switch empty until every runtime has registered again with the current controller.

---

## 3. Runtime agent

### 3.1 Where the lane branches

1. **Refusal before anything runs.** In `handle_job` (RA/agent.rs:1325), next to the Personal Browser refusal (1338-1355), and before heartbeats or secrets, `claude_code::refuse_unless_runnable(&job)` reports the failure with `fail_job_with_artifacts` and a `claude-code/failure` artifact `{code}` (2.6; plain `fail_job`, RA/controller.rs:1153-1162, sends no artifacts), and returns, when:
   - the job has an engine but this process has no ready grant;
   - the engine value is unknown;
   - any check in 3.9 that needs only the job and the captured grant fails: the job shape (apart from verifying the workspace token), the person and mode, the markers and the prompt. The token's verification needs the registration and the processor's verifier (RA/jobs/mod.rs:6343-6425), the folder pre-flight needs the refreshed checkout, and the per-turn probe belongs right before the spawn, so these run inside the turn instead (steps 2, 4 and 6 below).

   An unknown engine never falls back to Codex. Only the grant and probe refusals have a code of 5.5's table: no captured grant, a runtime off macOS or a Personal Browser runtime gives `binary_missing`, and a malformed grant gives its own reason. The other refusals (job shape, person, mode, markers, prompt, an unknown engine) fail with no code and a plain first line, and Studio shows the "anything else" sentence (D-I). The controller's gate keeps such jobs from reaching a runtime, so they show only if the gate fails.
2. **What `handle_job` skips for a lane job.**
   - `fetch_job_secrets` and `install_fetched_job_secrets` (1425-1434); the job uses `AgentRuntimeSettings::default()`.
   - The `SecretsRefreshTask` (1465-1474).
   - The `JobInputTask` (1476-1505).

   It keeps the heartbeat (1363-1388) and `JOB_PROCESS_ENV_LOCK` (1390-1402). The lock is harmless because a lane job is always alone in its batch. The child's environment comes from the startup snapshot, not from the process environment (3.4).
3. **The executor.** `AgentExecutor::run_apply_with_progress` (RA/agent_executor.rs:210-284) skips `job_proxy_auth::for_job` (222-227) for a lane job. Without the skip, a lane job would fail there before it starts: whenever the registration carries an envelope, which every registration does on a controller that can sign one (RC/runtime/register.rs:977, 1036), that call builds the grant only from the job's own envelope, and a job that has none fails as "job is missing its scoped proxy grant" (RA/job_proxy_auth.rs:42-54, 171-174). Beyond that call, only paths a lane job never reaches use the registration envelope: `run_apply_job_observed` (RA/jobs/mod.rs:7326, 7358) and the plan-worker lanes (RA/jobs/mod.rs:6101, 6156; RA/jobs/isolated_worker.rs:69, 141). Progress, reply drafts, rolling saves and the stopped-turn report (228-283) stay. Rolling saves never run on Desktop anyway: their gate needs a hosted checkout (RA/jobs/mod.rs:5965-5966), and Desktop's origin mode defaults to `desktop` (RA/config.rs:529-532). The gate also refuses any job with an engine, whatever its mode or write scope (11.12).
4. **The turn.** In `JobProcessor::run_apply_job` (RA/jobs/mod.rs:7253-7311), the call at 7281-7293 becomes a match on `job.engine`:
   - `Some("claude-code")` → `run_claude_code_turn` (new, RA/jobs/claude_code_turn.rs);
   - `None` → `run_apply_job_observed`;
   - anything else → an error.

   The shared tail stays, apart from the stopped-turn report's lane changes (3.6): turn records, lost-lease changes and baseline cleanup (7294-7310). `run_apply_job_observed` (7313) refuses on its first line if `job.engine` is set. So a lane job can never reach `ProxyEnvGuard` (7358; struct at 3799-3841), `ControllerTokenGuard` (7359), the routing preflight (7715-7772) or `codex_for_project` (7670).
5. **Batches.** `handle_job_batch` (RA/agent.rs:1201-1323) fails a lane job that arrives in a batch with any other job.

**New files:**
- RA/claude_code/mod.rs: capture, validation, environment snapshot, probe, capability, reuse latch;
- RA/claude_code/command.rs: argv and environment;
- RA/claude_code/supervise.rs: spawn, stop, timeouts, process tree;
- RA/claude_code/events.rs: the event adapter;
- RA/claude_code/job.rs: the checks of 3.9 that need only the job and the grant, and the session a turn resumes (built as a file of its own);
- RA/claude_code/preflight.rs: the folder pre-flight of 3.9 (built as a file of its own);
- RA/claude_code/saves.rs: the lane filter of 3.8 (built as a file of its own);
- RA/jobs/claude_code_turn.rs: the turn.

**Moved:** RA/process_tree.rs, from RA/isolated_tool_worker/process_tree.rs. It gets the cleanup latch as a parameter, since today it calls `super::mark_cleanup_unconfirmed` (:147, :160).

**Order inside `run_claude_code_turn`:**
1. Take `jobs::JOB_PROCESS_ENV_LOCK` (RA/jobs/mod.rs:365), as `run_apply_job_observed` does (7353). Then `ensure_lease_held` (4749).
2. `verified_workspace_token` (6343-6425). It is required: without it the turn fails before spawning, because a lane job has no controller token to fall back on.
3. Prepare the folder:
   - `prepare_workspace_dir` (6501);
   - `refresh_workspace_before_turn` (6511, as at 7372-7394);
   - the scaffold (7395);
   - `take_the_controllers_pages` (7399).

   A pre-turn refresh that refuses saves ends the turn before spawning, with the failure that `turn_that_cannot_save` builds (7847, 14996). The lane checks `saves_refused` itself, because that function ends only a turn that must write files and lets any other turn go on (15003-15011).
4. The pre-flight in 3.9, within its own deadline. A Stop ends it, and with it the turn.
5. Record the starting point:
   - the git baseline `collect_git_status_porcelain` (19530, used at 8264);
   - `turn_start.record` (8285);
   - `HeldPages::of_turn` (8303).
6. The per-turn probe (3.2), then `confirm_lease_held` (4760) as the last step before the spawn, the way the Codex lane confirms right before it sends a turn (4756-4759).
7. Spawn and supervise (3.3-3.7).
8. Save (3.8), then return `JobExecution` (3011-3021).

### 3.2 Finding and probing `claude`

**Capture.** At RA/main.rs:85, right after `personal_browser::capture_and_scrub_process_capability()`, a new `claude_code::capture_and_scrub_launch_grant()` runs. That point comes before all of these:
- any thread;
- the skill-pack directory export (89);
- `arg0_dispatch`, which may load `$CODEX_HOME/.env` (95-99);
- the launch-credential scrub (103);
- skill-pack shims joining PATH (116-121);
- any job's `set_var` of granted secrets (RA/agent.rs:2284-2287).

The capture:
- reads and then removes `INSTAFY_CLAUDE_CODE_BIN`, `INSTAFY_CLAUDE_CODE_PATH`, `INSTAFY_CLAUDE_CODE_USER_ID` and `INSTAFY_CLAUDE_CODE_ENV_JSON` (the login-shell values D26 grants, as a JSON object), following RA/personal_browser.rs:76-110 for the read and the removal only. That function stops startup on a bad value (`bail!` at 88-90, returned through `?` at RA/main.rs:85). Here, a value that fails validation leaves the runtime running with a not-ready capability (`binary_missing` or `binary_unsafe`);
- validates them:
  - the binary path is absolute;
  - its canonical target is a regular file with an execute bit;
  - neither the target nor its directory can be written by anyone but its owner, apart from the `admin` group (below);
  - the target is owned by the effective uid or by root;
  - neither the path nor its target is under `WORKSPACE_DIR` or the project folder override (`project_workspace_dir`, RA/config.rs:641-651);
  - PATH entries are absolute, existing directories that are not under those folders;
  - a granted `CLAUDE_CONFIG_DIR` (a directory) and `NODE_EXTRA_CA_CERTS` (a regular file) are absolute, owned by the effective uid or by root, not group- or world-writable, and not under those folders (D26);
  - the user id is a UUID;
- snapshots the allowlisted launch environment (3.4);
- stores everything in a `OnceLock`.

The ownership and writability checks also cover the granted path's own directory, every symlink on the way to the target, and the PATH entries the child gets. A directory passes when only its owner (the effective uid or root) can write it, or when its only other writer is the `admin` group, whose members are root-equivalent through sudo: Homebrew makes `/opt/homebrew/bin` writable by `admin`, so without that allowance 4.1's own `/opt/homebrew/bin/claude`, and any PATH that holds it, would be refused. The same rule applies to the target checks above and to Desktop's static validation (4.1). A PATH entry that fails is dropped; a granted path or link that fails is `binary_unsafe`. The checks run again before each spawn, on whatever target the path resolves to at that moment, since Claude Code's updates move it (4.1), and the runtime spawns that checked target, not the symlink.

The runtime never looks `claude` up by name. It never copies, wraps, patches or writes the binary.

**Probe.**
- It runs `<bin> --version` and `<bin> --help` with:
  - the lane environment;
  - stdin set to null;
  - a fresh, empty, runtime-owned working directory, so no project settings can load;
  - a 10 s timeout and a 256 KiB output cap, with the process killed on timeout.
- Precedents: `node_on_path` (RA/skill_packs.rs:734-746) and rathole's `--help` probe (RA/config.rs:695-710).
- It runs at startup, for the capability, and again at the start of every lane turn. `--version` runs every time; `--help` runs again only when the version, or the binary's canonical path, size or mtime, has changed.
- At startup its three commands (`--version`, `--help` and `auth status`, below) share one deadline, one command's 10 s: the capability goes out with the runtime's first registration, and a granted `claude` that hangs must not hold up that registration, and every Codex turn behind it, for three timeouts. A startup probe that runs out of time gives `probe_failed`, an `auth status` cut short included, and the timed re-probe below corrects it, at the cost of one more registration. Each command of a per-turn probe keeps its own 10 s.
- It never sends a prompt, and Instafy reads no credential. The one sign-in check is Claude Code's own documented `claude auth status`, run with the same environment, working directory and limits as `--version`. It exits 0 when signed in and 1 when not, and its JSON `authMethod` is one of `none`, `claude.ai`, `oauth_token`, `api_key`, `api_key_helper` or `third_party`. The runtime keeps only the exit status and `authMethod`, and discards the rest of the output. It reports only whether this is a Claude plan sign-in, as the capability's `planSignIn` (2.10): true only when the rule below gives the plan line. A lane surface that has this result says "Runs on your own Claude plan" only when `authMethod` is `claude.ai` or `oauth_token` on v2.1.286 or later; earlier versions also reported a Console sign-in's stored API key as `claude.ai`. Otherwise, and on surfaces shown before any probe, such as the consent dialog, it says the turn runs under the person's own Claude Code sign-in. That sign-in may bill their API or cloud account, and with a cloud provider or gateway the traffic goes there instead of to Anthropic. The proxy-exception text in 7.1-7.3 says the same.

**What "supported" means:**
- The version, parsed with `^\d+\.\d+\.\d+`, is at least 2.1.325, the version Phase 0 ran on. The maintainer raised the floor from 2.1.314 to it on 2026-11-19, together with `CLAUDE_CODE_LANE_VERIFIED_THROUGH` (B.4). It includes `--permission-prompts` (2.1.259), the time limit on background commands in `-p` runs (2.1.285), and the 2.1.314 fixes: `claude -p` no longer exits 0 with no output when startup fails, and a settings file excluded by `--setting-sources` no longer supplies some settings.
- The floor is the evidence for the documented flags in 3.3. `--help` is read only for the bare check below. A flag missing from `--help` is logged, never a probe failure: Claude Code's CLI reference says `--help` does not list every flag, and an unknown flag already fails at startup, before the run.
- **The bare check passes.**
  - The lane is not ready (`bare_default`) when the `--bare` help line says bare *is* the default in print mode, even when `--help` also lists `--no-bare` (D-J). On 2.1.325, Phase 0 item 1 found a `--bare` entry that does not say so and no `--no-bare`, and the runtime's reading of that help agrees (B.2).
  - Wording that bare "will become" the default, or that refers to a future release, does not count.
  - When `--help` lists `--no-bare` and bare is not the default, the lane passes it.

**Capability.** A new `apply_claude_code_capability` runs after skill packs (RA/config.rs:315-321). Following 654-693, it always removes any launch-supplied value first. Since 11.19 it is version 2, which reports the program once and each Claude Code login apart; the shapes below are version 1's, and each login's entry carries what they say about one login.
- When ready: `"claudeCode": {"version": 1, "ready": true, "cli": "2.1.x", "verified": true, "planSignIn": true, "partialMessages": true}`, with `verified` as 2.10 defines it.
- When not ready: `{"version": 1, "ready": false, "reason": …}`. The reason is one of `binary_missing`, `binary_unsafe`, `probe_failed`, `unsupported_version` or `bare_default`, which a probe gives, or `plan_limit`, which none does (below).
- While a plan limit holds the lane (11.11): `{"version": 1, "ready": false, "reason": "plan_limit", "resetsAt": "<RFC 3339, UTC>"}`. After a turn fails as `plan_limit`, the runtime holds the lane until Claude Code's reset time, the `rate_limit_event`'s `resetsAt` (seconds since the epoch on 2.1.325), at most 7 days ahead, or for an hour when it gave none; a reset time that has passed holds nothing. Meanwhile a probe runs nothing and says `plan_limit`, so a turn leased all the same fails as `plan_limit` at its per-turn probe, with the reset time. At the reset time the timed probe below probes again and publishes what it finds. The hold lives in memory only: a Desktop restart forgets it, and the next turn that reaches the limit sets it again.
- Absent when Desktop granted nothing, on any platform other than macOS in v1 (D18), and on a Personal Browser runtime.
- Never a path, which would reveal the OS user name.

The capability is fixed for each registration (it is sent at registration and renewal, RA/controller.rs:493-550). When a per-turn probe disagrees with it, runtime-agent registers again with the new value, so G6 refuses at send and Studio stops offering a lane that would fail at the runtime. While that value says not ready, runtime-agent probes again every 60 s and registers again when the result changes: no lane turn, and so no per-turn probe, runs to notice that the person has fixed Claude Code. While a plan limit holds the lane, it probes nothing until the reset time, and probes then, however soon that comes; a hold publishes its own value, which registers again too (11.11). Each registration keeps the value it sent, and the task that renews it compares that value with the published one when it starts and registers again at once when they differ, so a value published between a registration and the start of its renewal task reaches the controller at once, not at the next renewal. The per-turn probe is what decides: a result that is not ready fails the turn, with its reason, before anything starts.

**Reuse latch.** `claude_code::runtime_reuse_is_safe()` joins the check at RA/agent.rs:39-41. When cleanup is unconfirmed, the lease loop stops (1068-1071).

### 3.3 The exact command

```
<granted absolute path>
  --print
  --output-format stream-json
  --verbose
  --permission-mode acceptEdits          plan for a plan_only turn (11.12)
  --permission-prompts none
  --setting-sources user
  --strict-mcp-config
  --mcp-config <runtime-owned 0600 file containing {"mcpServers":{}}>
  --include-partial-messages
  [--no-bare]                            only when --help lists it
  [--resume <uuid>]                      only a session id the lane loader returned (2.7, 11.9)
```

How the process is wired:
- It is started with no shell, one argv element per item.
- The working directory is the space's folder (`Config::project_workspace_dir`, RA/config.rs:644-651).
- stdin gets the prompt (3.5), then EOF.
- stdout and stderr are piped.
- The MCP config file lives in a runtime-owned directory outside every space folder, and is removed when the turn ends.

Why each flag:
- **`--print`, `stream-json`, `--verbose`, `--include-partial-messages`:** a headless run that emits machine-readable events, with the text deltas that stream the reply draft (3.7).
- **`acceptEdits`, or `plan`:** the permission mode is the turn's execution mode's (11.12), from `metadata.execution_mode`: `acceptEdits` for `apply` (or none), and Claude Code's own `plan` for an automation's `plan_only` turn, which saves nothing (3.8). Every other flag is the same in both, and every `init` must report the mode passed (3.6). What follows is `acceptEdits`'s:
  - File edits inside the folder are approved, and so are `mkdir`, `touch`, `rm`, `rmdir`, `mv`, `cp` and `sed` on paths inside it, so the turn can do coding work, including deleting and moving files that are then saved. Writes to protected paths such as `.git` and `.claude` still need approval, and are declined, with one exception: Claude Code's auto memory for the folder (below). A tool that writes such a path itself, rather than as an edit, may not ask: by a reading of 2.1.325's code, unconfirmed, a durable `CronCreate` writes the folder's `.claude/scheduled_tasks.json` without asking (1.2).
  - An explicit mode also overrides the Manual default of `-p` (version 2.1.302 and later), and overrides the person's own `defaultMode`, which might be `bypassPermissions`. That mode must never apply to a folder whose files come from teammates.
  - Edits outside the folder still need approval, and are declined, with two exceptions:
    - **Claude Code's auto memory for the folder.** Claude Code writes its notes for this folder under `~/.claude/projects/<slug>/memory/`, which every `init` names as `memory_paths.auto`, without approval: in acceptEdits, as Phase 0 ran it, and by a reading of 2.1.325's code in any permission mode. In Phase 0 a lane turn's two writes there succeeded with no denial, while the same flags declined writes to other folders outside the space and to the folder's `.claude/` (items 11 and 14, B.2). Claude Code documents those notes as loading in the person's later sessions in the folder, lane turns and their own terminal sessions alike (1.2).
    - **A directory the person's own settings add** (`permissions.additionalDirectories`). Claude Code's documentation says edits there follow the permission mode, so `acceptEdits` approves them as it does in the folder. Phase 0 item 11 therefore holds only when the person's settings add no directory: every `init` it saw reported `additional_directories: []`, and both declines of an outside write came from Claude Code's working-directory check. The runtime does not check this.
  - This bounds edits only. Bash commands that the person's own allow rules permit can write anywhere. Claude Code's permission settings, not runtime-agent's containment, bound its tools (7.1).
- **`--permission-prompts none`:** anything else that would need approval is declined. Nobody can answer mid-turn in this lane: runtime-agent has no channel that could carry Claude Code's permission prompts to the person. It runs Codex with no approvals (`AskForApproval::Never`, RA/codex.rs:2630-2631), fails `approval_required` jobs as not implemented (RA/agent.rs:1678-1696), and starts no `JobInputTask` for a lane job (2.8). The prompts a person does answer mid-turn, such as the Shared Browser's for its browser steps (packages/runtime-agent/assets/shared-browser-approval.js:33-40), belong to Instafy's own tools.
- **`--setting-sources user`:**
  - The person's own user settings, hooks, plugins and allow rules load.
  - Whatever the person's sign-in brings, if it is not tied to a settings file, loads too. Every signed-in Phase 0 run listed skills (`anthropic-skills:*` and a `schedule` skill), a web-fetch agent and the `RemoteTrigger` and `PushNotification` tools that the signed-out run, with an empty configuration folder, did not list, and the signed-out run listed the `WebFetch` tool, which no signed-in run listed (B.2). That run changed the sign-in and the configuration folder together, so that the account delivers them is an inference. They load in a lane turn, whose `init` lists them; no run compared that list with the person's own sessions (1.2, 7.4).
  - The space's `.claude/settings*.json` does not. Teammates write those files, and they can carry hooks, `env` (which could set `ANTHROPIC_BASE_URL`), `apiKeyHelper` and plugins.
  - Project memory stays out too. The project CLAUDE.md files (in the working directory and its parents), their imports and `.claude/rules/` load only through the `project` source, and `CLAUDE.local.md` only through `local`. So nothing Instafy seeds into the folder (step 3 in 3.1) reaches a lane turn as instructions. Phase 0 item 2 held on 2.1.325, with caveats, for `AGENTS.md` as well; its `claude-md-and-agents-md` variant, positive controls, files loaded on demand below the root and the floor version are still open (9, B.2, B.4).
- **Strict, empty MCP:** no MCP server loads. That covers:
  - `.mcp.json`;
  - the person's own MCP servers and plugin servers;
  - claude.ai connectors;
  - the Instafy plugin's `instafy mcp`, which would act as the person's CLI session (packages/instafy-cli/src/mcp.ts:14-22).

  Phase 0 item 3 confirmed this on 2.1.325 for a root `.mcp.json` and a claude.ai connector. Its setup had no MCP server of the person's own and no plugin server, so those two kinds are still to check (B.4). The launch check that fails a turn whose `init` lists any server (3.6) is the backstop meanwhile, for a server that `init` lists.
- **`--resume` without `--fork-session`:** `--resume` reuses the session id, so a resumed turn writes into the stored session, and the stored id changes only when a turn completes (2.7). A stopped turn's partial work therefore stays in a resumed session, and the next turn continues from it, as it would in the person's own terminal after an interrupt. A stopped first turn stores no id, so the next turn starts a new session.

**Never passed** (a test asserts the exact argv):
- `--bare` or `--dangerously-skip-permissions`;
- the `bypassPermissions`, `dontAsk` or `auto` modes;
- `--system-prompt`, `--append-system-prompt` or any variant of them;
- `--allowedTools` or `--disallowedTools`;
- `--add-dir`, `--settings` or `--model`;
- `--max-turns`, `--continue` or `--fork-session`.

The binary is never modified, wrapped, copied or bundled, and its sign-in methods are left alone.

### 3.4 The exact environment

The runtime calls `env_clear()`, then sets only the following values: allowlisted values from the startup snapshot, the values Desktop granted, a `PATH` built from values captured at startup, and one constant.

- **From the snapshot:** `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, `LANG`, `LANGUAGE`, `LC_ALL`, `LC_CTYPE`, `TZ`, `SSL_CERT_FILE` and `SSL_CERT_DIR`.
  - This is `PERSISTENT_HELPER_BASE_ENV_KEYS` (RA/model_environment.rs:112-130) minus `PATH`, `TERM`, `COLORTERM`, `TMP` and `TEMP`.
  - `TMPDIR` was already sanitized at RA/main.rs:40.
- **From the grant (D26):** `CLAUDE_CONFIG_DIR`, `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY` and `NODE_EXTRA_CA_CERTS`, with the person's own login-shell values from `INSTAFY_CLAUDE_CODE_ENV_JSON`, each only when Desktop granted it. A granted `CLAUDE_CONFIG_DIR` or CA file that fails the checks in 3.2 makes the lane not ready (`binary_unsafe`); it is never left out. Without the granted `CLAUDE_CONFIG_DIR`, Claude Code would load its default configuration directory, with its own sign-in, hooks and allow rules. Any other name in that object is ignored.
- **`PATH`, built from these sources, in order:**
  1. the directory of the granted path;
  2. Desktop's login-shell entries (`INSTAFY_CLAUDE_CODE_PATH`);
  3. the launch `PATH` from the snapshot, taken before skill-pack shims are appended (RA/main.rs:116-121).

  The entries are deduplicated, absolute and existing, and never under the workspace root or the project folder. The native installer's target is a single binary that needs nothing on PATH to start. An npm `#!/usr/bin/env node` launcher needs `node`, and its target's directory, the package under `{prefix}/lib/node_modules`, holds none. npm links the command into `{prefix}/bin`, so entry 1 finds `node` when npm's prefix is node's own, as with nvm or Homebrew; with a custom npm prefix, or a granted link that points to that link, `node` comes only from entries 2 and 3.
- **One value Instafy sets:** `ENABLE_CLAUDEAI_MCP_SERVERS=false`.
  - It is documented by Claude Code and only makes it load less, namely claude.ai connectors.
  - It does not depend on `--strict-mcp-config`.

**Never passed:** any other variable. In particular:
- every `ANTHROPIC_*` and `CLAUDE_*` name, apart from a granted `CLAUDE_CONFIG_DIR`, which carries the person's own value;
- `OPENAI_*`, `CODEX_*`, `PROXY_*`, `CONTROLLER_*`, `RUNTIME_*`, `ORIGIN_*` and `INSTAFY_*` (including `INSTAFY_TURN_*`);
- the space, project and conversation ids;
- `ALL_PROXY`, and `HTTP(S)_PROXY` and `NO_PROXY` from anywhere but the grant;
- `NODE_OPTIONS`, and `NODE_EXTRA_CA_CERTS` from anywhere but the grant;
- `DYLD_*`, `LD_*` and `TERM`;
- granted project secrets;
- everything in `INTERNAL_CREDENTIAL_ENV_KEYS` (RA/model_environment.rs:6-84).

**Why a snapshot.** By the time a lane turn runs, the live process environment may hold:
- granted secrets from other jobs (`set_var`, RA/agent.rs:2284-2287);
- the proxy key, as `OPENAI_API_KEY` and `CODEX_API_KEY`;
- `CONTROLLER_ACCESS_TOKEN` (RA/jobs/mod.rs:3799-3911).

It may also have lost `HOME`, if a job had a secret of that name, which is removed when the job ends (RA/agent.rs:2276-2282). And `arg0_dispatch` may load `$CODEX_HOME/.env` (RA/main.rs:95-99). The snapshot is taken before all of these.

**Authentication configured in Claude Code's own user settings still works. A sign-in kept only in shell variables, such as `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`, never reaches it: that is the price of limit 5 (1.1).** A person who uses an API key or a gateway sets it in their own Claude Code user settings (`env`, `apiKeyHelper`), which load under `--setting-sources user`. Instafy neither supplies nor removes those settings. A configuration directory, network proxy or CA bundle set in the person's login shell reaches Claude Code through the grant above (D26).

### 3.5 The prompt

The prompt is exactly the UTF-8 bytes of `payload.prompt_text`, the person's recorded message, written to stdin and followed by EOF.
- **It is not in argv:** argv shows in `ps`, has length limits, and could be read as a flag. D30's fallback would put it in argv after `--` and accept that `ps` shows it; it is not built (below).
- **Nothing is added:** no history, memory, skills, context cards, attachments, browser cards, preamble, JSON schema or Instafy instructions. `build_turn_prompt` and `granted_turn_prompt` are never used.
- **No follow-up input from Instafy:** no steer, wrap-up, continuation or retry. Claude Code's own messaging socket can still bring words from another program of the same OS user into the session (1.2).

Claude Code loads its own memory. Of the CLAUDE.md files and rules, a lane turn under `--setting-sources user` loads only the person's own `~/.claude/CLAUDE.md` and user rules: Claude Code's documentation says project CLAUDE.md files (in the folder and its parents), their imports and `.claude/rules/` load only through the `project` setting source, and CLAUDE.local.md only through `local`. So no Instafy-written text reaches a lane turn through the seeded CLAUDE.md, AGENTS.md or INSTAFY.md, though Claude Code can still open those files as ordinary files. Phase 0 item 2 held on 2.1.325, with caveats, AGENTS.md included; what it still needs before phase 8 is in B.4. Claude Code also documents loading the person's auto memory for the folder, which it writes itself, whatever the setting sources, and Phase 0's token counts fit that (1.2, 3.3). Continuity comes from `--resume` and from Claude Code's own memory, never from Instafy.

`-p` with no prompt argument reads the prompt from stdin: Phase 0 item 4 held on 2.1.325, so D30's fallback, the prompt as the final argv element after `--`, is not built.

### 3.6 Supervision

**Spawn.**
- `tokio::process::Command` with `env_clear()`, the allowlist, `current_dir(folder)`, piped stdio and `kill_on_drop(true)`.
- No `process_group(0)`. `claude` stays in runtime-agent's own process group, which Electron created (DRA/index.ts:878-887) and which it signals and proves gone as a unit (DRA/index.ts:571-647). The tree proof comes before the controller is told the runtime stopped (DA/main.ts:1076-1078).
- That group holds `claude` and its own helpers, such as the git it runs, never its commands. Phase 0 item 9 showed that Claude Code's Bash tool runs every command, in the foreground or the background, in a shell that is a child of `claude` and leads a session and process group of its own. So Desktop's group stop and its proof never cover a command, and a group of `claude`'s own would not cover them either; it would only take `claude` out of Desktop's signals. The tracker below follows parent links whatever the session, so while runtime-agent lives it stops them, and Claude Code also stops a running background command on SIGTERM (bash-end, B.2). What happens after runtime-agent dies is in 1.2.
- On Windows the runtime's job object (RA/main.rs:27-32) would cover it, but v1 advertises no capability there.
- A `ProcessTree` (moved) observes descendants every 50 ms, as the isolated worker polls it (RA/isolated_tool_worker.rs:392, 408-409); `observe` (process_tree.rs:112-151) has no interval of its own. It keeps reparented ones it has already seen. The root is not a group leader, so `killpg` stays off (process_tree.rs:160-170) and descendants are killed one by one.
- What the polling costs (D-F). On macOS an observation reads only the tracked subtree, every 50 ms as before: the kernel's record of each tracked process (`sysctl`'s `KERN_PROC_PID`, which gives one for any user's process and for a zombie) and the list of its children (`proc_listchildpids`). Elsewhere it still reads every process on the computer through sysinfo, as Linux's isolated tool workers always have. The ignored test `process_tree::tests::what_observing_every_50_ms_costs` measures it (run by hand on a release build with `--ignored --nocapture`). Reading every process cost about 74% of one core on a debug build in phase 4, on a Mac with 770 processes. In phase 8 it cost 38% to 53% on a release build, on an M1 Max with 730 to 840 processes, about 92% of it system time, since the kernel answered for every process on every observation. The subtree read was measured on 2026-11-18 on that M1 Max with 710 to 760 processes, in turn with the old tracker over four one-minute runs each. It costs 0.3% to 0.6% of one core, 0.16 to 0.30 ms for each observation, where the old tracker cost 37% to 59%. Polling less often would also have cost less, but it would have widened the window in which a process that forks and exits leaves its child unseen. A record the tracker cannot read counts as a process that still runs, so a tree never confirms what it could not read. And with reads this fast, the stop path waits 25 ms after each round of SIGSTOP before it walks again, since a process stopped inside `fork` finishes the call first and its child appears only then (process_tree.rs:211-240).

**Bounds.**
- stdout lines are at most 8 MiB. A longer line fails the turn as `crashed`, as do more than 50 lines that do not parse.
- stderr keeps its last 16 KiB in a ring buffer, used only for classification and Details. The isolated worker keeps a bounded 16 KiB (RA/isolated_tool_worker.rs:368-380). The reader writes into a buffer the turn keeps, so when a process that escaped the tracker still holds stderr open and the reader is stopped after 1 s, the text read so far is kept. A tail cut short at its start leaves out its first line, and its end is redacted as a draft's is: an end that could be the start of the folder's or the home directory's path, a whole one included, is left out, because a reader stopped between two parts of a write, or a writer killed in the middle of a line, can cut the tail inside a path.
- The run log is bounded like the Codex run log (RA/jobs/mod.rs:135-149).
- From every line it keeps, whatever its type, the run log drops each key whose name contains `cost` or `credential`, in any letter case and at any depth, such as `total_cost_usd`, `costUSD`, `costBasis` and `credential_expires_at`, so a later version that adds one to another line loses it too. Of a `result` it also drops both per-model usage maps, `modelUsage` and `model_usage_since_last_result`, whole; of a `rate_limit_event` it keeps only `type`, `uuid`, `session_id` and, of `rate_limit_info`, `status` and `resetsAt`; and it leaves out what A.2 lists. On 2.1.325 a result carries a second API-price estimate and the sign-in's expiry, and a rate-limit line carries the plan's usage and overage state (Phase 0, B.2). The run log reaches every member who can read the chat, through the reply's metadata (2.6, 5.7).

**Redaction.**
- Every string the lane sends to the controller has `sk-ant-[A-Za-z0-9_-]+` replaced. That covers steps, drafts, the reply, failure text, the run log and the stopped-turn report, so Instafy never stores an `sk-ant-` value that Claude Code or a tool printed. That Claude's OAuth access, refresh and setup tokens also start with it is unverified (6).
- The absolute folder prefix becomes relative, and the home directory prefix becomes `~`, because both name the OS user. Claude Code also names its own per-folder directories with a slug of the folder's absolute path, which Phase 0 found in `init`'s `memory_paths.auto`, in a command that read the memory index and in a background command's output file (B.2), so the redactor also replaces the slug spellings of the folder and of the home directory. Command output, tool inputs and the run log can name paths outside the folder. So can the pre-flight's failure text (3.9), which quotes git's own words about a repository it could not read, and it goes through the same redaction.

**Stop.** A Stop arrives as the heartbeat's 409, which fires the cancel signal (RA/agent.rs:162-171), or as a refused message post (RA/agent_executor.rs:384-396).
1. SIGTERM goes to the `claude` pid only, never to the group, because the runtime is in that group. Claude Code documents exit code 143 for SIGTERM.
2. Wait up to 5 s.
3. `terminate_and_confirm` (process_tree.rs:175-282) sends SIGSTOP to every observed descendant and to the root, waits 25 ms for a fork already under way to finish, and walks again, until a walk finds nothing new. It then sends SIGKILL, and confirms they are gone within 3 s.
4. If that cannot be confirmed, the cleanup is marked unconfirmed, and the reuse latch stops leasing (3.2).
5. The turn returns the lost-lease error: there is no completion. The executor sends the stopped-turn report (RA/agent_executor.rs:276-282). The shared code that builds it changes for lane jobs. `TurnStart::attach_to_lost_lease` (RA/jobs/stopped_turn.rs:98-123) applies the lane filter (3.8). `StoppedTurnChanges::report` (286-332) names files by folder-relative paths, as the lane's own steps do, and stamps `provider: "claude-code"`. The controller matches the report's paths to the steps' paths as written (RC/agent/stopped_turn.rs:126-131, 208-215), so both must use the same form.

**Timeouts.**
- Wall clock: `INSTAFY_CLAUDE_CODE_TURN_TIMEOUT_SECONDS`, default 2700, allowed range 60 to 3000. The save at the end of the turn (3.8, step 4) uses the job's internal workspace token. The controller mints it once, at lease, with a lifetime of max(`AGENT_TOKEN_TTL_SECONDS`, 3600) s, and nothing renews it (RC/agent.rs:2050-2054; RC/config.rs:1407-1411; RA/jobs/rolling_saves.rs:18-20). The cap leaves at least 600 s of that lifetime for the steps before the spawn and for the save; of those steps, the pre-flight stops at its deadline of 60 s (3.9). Longer turns wait for a workspace-token renewal (D11).
- Stall: 15 minutes with no stream event.

Either one uses the same kill path and fails the turn as `turn_timeout` or `stalled`. Nothing is saved.

**End of the turn.** A `claude -p` run can stay open after its `result`. It waits for a background command the main conversation started, such as a dev server, until the command exits or reaches its time limit: 10 minutes by default with a text prompt, up to 2 hours when Claude passes a `timeout`. It also waits for Monitor watches, pending `/loop` wakeups, and background subagents and workflows; by a reading of 2.1.325's code, a Monitor watch can run with no timeout, until it is stopped or the session ends. Every turn that background work starts opens with a `system/init` of its own and prints another `result`, though not every notification starts one (below). In `-p`, a subagent Claude spawns starts in the background unless Claude chooses to wait, so its outcome can arrive only in a later turn. Once nothing is left to run, `claude -p` exits by itself: the two Phase 0 runs with background work that were left to end on their own, `background-agent` and `bash-wait`, exited 0 after their follow-up turns (summary line 5 of each).

Phase 0 (item 5, B.2) showed on 2.1.325 that such a follow-up turn can run before the main turn's `result` is printed. In one run a background subagent finished just after the main turn's last model response, before the main turn printed its `result`: Claude Code ran the subagent's follow-up turn, with a second `init`, and only then printed the main turn's `result`, an interim sentence, and the follow-up's `result`, the subagent's answer, one after the other. By a reading of 2.1.325's code, `-p` holds a `result` back while a background subagent runs, and for up to 300 s while one has ended and its notification is not queued yet, and prints what it held back, in turn order, just before the next `result` it does not hold back. So a subagent still running when the main turn ends has its follow-up turn start before the person's `result` is printed. In another run, the main turn printed its `result` while a background command still ran, and the command's follow-up turn came after it. A follow-up's `result` carries an `origin` whose `kind` is `task-notification` and whose `runId` is the `run_id` its task started with; the `result` of the person's own turn carries none. The lane as first built ended at the first `result` that arrived with no task live, so in the first run it replied with the interim sentence, as a success, and the answer never reached the reply.

The adapter tracks the live background tasks from the `system/task_started`, `system/task_notification` and `system/background_tasks_changed` events, leaving out `ambient` ones. It also keeps each task whose `task_started` or task-list entry names a `run_id`, by that `run_id`, and counts the top-level `system/init` lines that passed the launch checks and the top-level `result` lines.
- A top-level `result` ends the turn only when all of these hold:
  - every top-level `init` read has its top-level `result`;
  - no live task is anything other than a background command or Monitor watch (`task_type` `local_bash`), for example a background subagent or workflow;
  - no task the turn started, its subagents' included, awaits its follow-up turn. A task that names a `run_id` awaits one, unless it is a background command, a Monitor watch or an `ambient` task, until a top-level `result` arrives whose `origin.kind` is `task-notification` and whose `origin.runId` is that `run_id`. A held turn's `result` that names the run does not end that wait; the next top-level `result` that is not held does (below). A task that does not say where it runs, or what it is, awaits one too. A task that says it runs in the foreground (`is_backgrounded: false`) never does, unless a later task list names it, which the adapter reads as running in the background: a foreground task's outcome is its tool result. Apart from a later event that marks a task `ambient`, or says it is a background command or runs in the foreground where earlier events said nothing, nothing else releases a task, so one whose notification Claude Code folded into the running turn stays awaited (below).

    A task one of the turn's subagents started awaits its follow-up turn as any other task does: the adapter does not tell the two apart. By a reading of 2.1.325's code, where such a task's notification goes under `-p` depends on what the task is. A background subagent or workflow notifies the subagent that started it only while that subagent's run is still running. Once that run has ended, whether it completed, even with commands of its own still running, failed or was stopped, the notification goes to the main conversation, as any task's does, and starts a follow-up turn that names the task's own run. A notification that went to the subagent starts no follow-up turn, and the follow-up wait below bounds that wait, as it does for one that reaches the subagent during its last model request, which 2.1.325 drops when the subagent ends with nothing keeping it alive. A background command or Monitor watch that a subagent started notifies that subagent alone, whatever its state, and the lane awaits neither. A subagent that ran in the foreground, failed or was stopped has its commands and watches stopped when it ends. When a background subagent's run ends while such a command or watch of its own still runs, the subagent has already notified the main conversation, in a report that 2.1.325 marks as possibly interim, and the command's or watch's notification then resumes it as a new run: a `task_started` with the same `task_id`, a new `run_id` and the same parent, whose end starts a follow-up turn that names that new run. The adapter awaits the new run as a task of its own once an event names it, but nothing holds the turn for it before then, since a live command or watch never does. So when nothing else holds the turn, it ends at the subagent's first follow-up, and the runtime's stop path ends the command or watch before the subagent resumes (B.4).

    A task that names no `run_id`, the shape of the fixtures written before Phase 0, holds the turn only while it is live. On a version whose task events name a `run_id` but whose follow-up `result`s carry no `origin`, nothing releases the wait: a task whose end was seen holds the turn until the follow-up wait below ends it, and one whose end was never seen until `claude` exits.
- **Notifications folded into the running turn.** By a reading of 2.1.325's code, the main conversation can also fold the notifications that wait for it into its running turn: when a tool step goes on to another model request, it takes them from its queue and adds them to that request, and a notification folded in starts no follow-up turn. Claude Code prints nothing of its own when it does, and the lines around it read the same when nothing was folded in. The lane does not try to detect a fold. Each sign it could read has a hole, by the same reading, and each hole would end the turn at the interim reply, before the answer:
  - a tool result does not show a fold: a tool step can end the turn instead, when a tool was deferred, a hook stopped the turn (the person's own hooks included) or a tool's result ended it, and such a step folds nothing in;
  - nor does the next model request: a worktree subagent's notification is queued only after its ended `task_notification` line is printed, behind the subagent's git work, so the request can start before it is queued; and the fold screens the notifications it takes, so one can stay in the queue while the request starts.

  So a task that ended without a follow-up turn stays awaited. If its notification was folded in after all, no follow-up turn comes, and the turn ends at the results read in one of two ways: `claude` exits by itself, as it does once nothing else runs, or the follow-up wait below runs out, while something else keeps `claude` alive, such as a background command or a Monitor watch. Phase 0 showed no fold.
- **Turns held for the next.** By a reading of 2.1.325's code, when the main conversation takes a task's notification to run while another notification it can be coalesced with is already queued behind it, `-p` runs the first as a held turn: one that adds the notification to the conversation, makes no model request and leaves the answer to the next turn. A subagent's, a background command's or a Monitor watch's end can be held, or be the notification behind a held one; a Monitor watch's event cannot. A held turn prints an `init` of its own, then a `result` of subtype `success` with `is_error` false, `num_turns` 0, an empty `result`, a null `stop_reason`, zero usage and the held notification's `origin`, a `task-notification` that names its run. The next turn is normally that of the notification queued behind it, under its own `origin`, and it answers both; it can be held in turn, so several held turns can come in a row. When no other message is queued, 2.1.325 runs a turn it owes the held notification instead, an empty prompt of its own whose `result` has no `origin`. Held `result`s print in turn order, as the others do, but can come after later turns' `init`s while `-p` holds `result`s back (above). A flag on Anthropic's server, on by default, controls the hold, and no setting or variable of the person's or the lane's turns it off, so the adapter expects it. No Phase 0 run printed a `result` of that shape.

  The adapter reads a top-level `result` as a held turn's when its `origin` is a `task-notification`, with or without a `runId`, its `num_turns` is the integer 0, its `result` is the empty string and it is no error. Such a `result` counts toward the first condition, the usage and the denials as any other, and never becomes the reply. The run it names is not followed up there, so a task that awaits its follow-up turn still does; the next top-level `result` that is not held follows up every run the held turns before it named, then reads its own `origin` as usual. That next `result` gives the reply when its own `origin` lets it, and also, whatever its `origin`, when a held `result`'s `origin` would have let that one: a background command's follow-up that answers a subagent's held notification gives the reply, and so does the turn owed to it. By the same reading, the turn that answers a held notification is normally the one queued behind it or the turn owed to it, but 2.1.325 can take another queued message first. The adapter takes the next `result` that is not held as the answer whatever started its turn, a peer message included. The turn owed to a held notification has no `origin`, so it reads as the person's own turn's and can give the reply, whichever notification it answers, a held background command's included. A peer message's report, a handback, can be held behind another the same way; only the report contract produces one, in a permission mode the lane does not use, and its `origin` is `peer`, which the adapter does not read as a held turn's. The end-of-turn check runs after a held `result` as after any other: a held subagent's run keeps the turn open, while a held background command's run, with nothing else awaited, does not, so the turn can end before the turn owed to it runs. During the follow-up wait, a held turn of a task the wait keeps comes just before the turn that answers it, so it restarts the grace with no restart used, even after the last one; each held turn is one notification's, so this cannot go on, and should nothing answer it, that grace runs out. A held turn of another task is a turn in between like any other. The `result` that answers a held turn follows up the held run, which is progress when the wait keeps that run.

  The shape is not a held turn's alone. By the same reading, a notice that repeats a usage limit a subagent hit prints the same line under the subagent's run, and so does a subagent's report pointer, which only a permission mode the lane does not use produces. So do the notices that a resumed session queues at its start about the previous session's background tasks that left no record of their end, and those name no run. The adapter reads all of them as held, and no turn answers them: a run one names stays awaited until the follow-up wait or `claude`'s own exit ends the turn. When Claude Code also reported a request it refused for the plan's limit, a `rate_limit_event` whose `status` is `rejected`, a held `result` that could have been the reply and that no later `result` answered fails the turn as `plan_limit`: the subagent behind it stopped at the limit, which the reply read does not say. A notice that names no run holds nothing. By the same reading, a resumed session runs those notices before the person's own turn, whenever the turn before left such a task, as one the runtime stopped at that turn's end, a dev server for instance, may leave. So nothing ends the turn, or starts the follow-up wait, before the person's own `result`, which has no `origin`, was read: the notices before it only delay the turn (B.4). A held turn that a `UserPromptSubmit` hook of the person's blocks prints a `result` with text instead, which reads as an ordinary follow-up of the held run.
- **The follow-up wait.** A notification can be folded in, as above, or go to the subagent that started its task, and then no follow-up turn comes. So once a top-level `result` was read, every top-level `init` has its `result`, nothing live holds the turn and every task that still awaits its follow-up turn has ended, the turn waits only for follow-up turns, and `claude` gets a grace of 15 s (`FOLLOW_UP_GRACE`) to start one. By a reading of 2.1.325's code, a follow-up turn's `init` comes only after Claude Code has run the person's own `UserPromptSubmit` hooks for it, refreshed its tools and rebuilt its system prompt. Phase 0's runs, whose record cannot show whether such a hook ran, saw a follow-up's first assistant line, a model request after its `init`, 1.3 s after its subagent ended in `background-agent` and 1.9 s after its command ended in `bash-wait`, by the streams' own timestamps (background-agent lines 34 and 45, line 34 being the subagent's last line before its notification; bash-wait lines 31 and 52, the command's end taken as its launch plus its 15 s sleep); 15 s leaves room for a slow hook. The wait runs only while `claude` stays alive with nothing else holding the turn.
  - A new top-level `init` takes the turn out of the wait, and the turn then reads on to that `init`'s `result`. Whenever the turn stops waiting only for follow-up turns and later waits only for them again, with no progress in between (below), the grace starts again, as a restart, and the time in between counts toward no grace. Another top-level turn does that, such as a Monitor watch's event turn, a background command's follow-up or a peer message's turn, and it needs the restart: by the same reading, Claude Code runs queued notifications one turn at a time, so an awaited follow-up queued behind another notification starts only after that one's turn.
  - One wait restarts its grace at most 5 times (`FOLLOW_UP_REARMS`), since a Monitor watch can keep its event turns coming as long as it runs. After the fifth restart, the next time the turn waits only for follow-up turns, it ends at once. One wait thus lasts at most six graces, 90 s, plus the turns in between; progress starts another, and the wall clock bounds them all.
  - A wait keeps the tasks that await their follow-up turns when its first grace starts, all of which have ended. Progress starts a fresh wait, with no restart used: one of those tasks no longer awaits its follow-up turn, as when a `result` follows it up. Nothing else is progress, the turn that answers a held one aside (above): not a held turn, a Monitor watch's event turn, a background command's start, end or follow-up, a peer message's turn, a task in the foreground or a follow-up that names a run the turn did not start, nor a task that a turn in between starts, its end or its follow-up. So turns in between that each start a task of their own still use up the restarts, two a task when it ends within its turn and is followed up; a held turn of a task the wait keeps uses none (above).
  - When the wait runs out, the turn ends at the results read, as at any end of turn: a follow-up that never came fails nothing, and the run log records `{"type": "instafy.ended_without_follow_up", "runs": N, "grace_ms": 15000, "restarts": R, "claude_exited": false}`, N being the tasks still awaited and R the restarts the wait used.
  - When `claude` exits by itself while the turn waits only for follow-up turns, with 0, or with 1 after a last top-level `result` that was an error, whichever turn's, the turn ends there as the wait would, at the results read, and the run-log line says `"claude_exited": true`. By a reading of 2.1.325's code, every turn `claude` ran has printed its `result` by then, held turns' included, and these two exits say nothing the `result`s do not: a `claude -p` with stream-json output that comes to its natural end exits 1 only when the last line it wrote that counts, from any turn, is an error `result`, such as a background command's follow-up that failed, and 0 otherwise. So the reply's `result` alone says whether the turn succeeded. Any other exit during the wait is judged by its exit status: the turn fails, as `crashed` unless something else classifies it, and the run log gets no such line. That covers 1 after a last `result` that was no error, 143 from a SIGTERM the runtime did not send, any other code and a signal. Exited at any other time, `claude` is judged by its exit status and the reply's `result` (below).
  - By the same reading, a crash of `claude`'s run loop, and an error that escapes a turn, first write an error `result` of their own, with no `origin`, so such an exit is 1 after an error `result`: the turn ends as the wait would, that `result` becomes the reply as the person's own turn's would, and the turn fails by it, with no code (5.5). Exit 1 after a `result` that was no error comes from a crash whose `result` could not be written, from repeated uncaught exceptions, or after a notice that repeats a usage limit (above), whose `result` reads as a held turn's while the exit follows the `result` before it. SIGTERM gives 143 only when it comes before `claude`'s own shutdown has started, SIGHUP gives 129, and SIGINT gives 0, even after the error `result` of the turn it interrupted; SIGKILL and the system's out-of-memory kill end `claude` by the signal. Desktop's stop signals the whole group, runtime-agent included, so a turn it stops ends as a shutdown (below). A `claude` that exits, or starts its own exit, before the runtime has read the `result` that ends the turn is judged by its exit status too, and that status can follow a later turn's error: such a turn fails though its reply succeeded.
  - No grace applies while a task that holds the turn is live, while an `init` read has no `result`, to a task whose end was never seen, or once `claude` has exited.
  - runtime-agent's supervisor asks the wait after every line it reads, so it sees each turn in between however `claude`'s output was split into reads, and on every 50 ms tick, so a grace runs out between lines too. The live suite's turn loop asks the same helper, `supervise::FollowUpWait`, the same way (9).
- Otherwise the adapter keeps reading, within the wall-clock and stall limits. A turn whose conditions never hold, such as one with an `init` whose `result` never comes, ends when `claude` exits by itself, and is judged by its exit status and the reply's `result` as below.
- When they hold, or the follow-up wait runs out, the runtime records the `result`s read and stops `claude` as Stop does (steps 1 to 4 above): SIGTERM, on which Claude Code terminates the process tree of any running Bash command, then up to 5 s, then `terminate_and_confirm`. It ignores anything printed afterwards.
- The reply, and whether the turn succeeded, come from the latest top-level `result` read that can be the reply: one whose `origin` is none, which is the person's own turn's, or a `task-notification` that names a run other than that of a background command or Monitor watch the turn or one of its subagents started. That covers the follow-up of any task the turn awaits, a subagent's or a workflow's, or that of a task a subagent started, whichever turn started the task, and that of a run the adapter does not keep. A background command's follow-up only says that the command ended, and a `result` with any other `origin`, such as the end of a turn that a message from another session started (`peer`, 1.2), is not the person's: neither becomes the reply, unless it answers a held turn (above). Nor, once any task event of the turn has named a `run_id`, does a `task-notification` that names no run, such as a Monitor watch's event turn: by a reading of 2.1.325's code, a Monitor event's notification carries no task id, so its `origin` names no run, while a task's follow-up names its own. While no task event has named one, the shape of the fixtures written before Phase 0, such a `result` can still be the reply. A held turn's `result` never is (above). The first condition counts every top-level `result` all the same, whatever its `origin`. Usage is summed over all the turn's top-level results, and their permission denials are combined (2.6, 3.7). Exit 143 after the runtime's own SIGTERM counts as exit 0. The `result` row in 3.7 and the success test in 3.8 follow this rule.

  The rule does not ask whose request a task serves, because the lane cannot reliably tell. By a reading of 2.1.325's code, a task can be named first during a later turn than the one that launched it, as when a subagent that its own command or watch resumes starts a new run (above); a task that an agent inside a workflow or a teammate launched carries no `parent_task_id`, which 2.1.325's own schema leaves out whenever the launcher has no task id of its own; and a background command's follow-up can go on with the person's request. A rule that let only the tasks of the person's own request give the reply would leave some of them out, and each one it left out would bring back the interim reply. So a helper that a turn in between started, such as a Monitor watch's event turn, a background command's follow-up or a peer message's turn, gives the reply when its follow-up comes last.

Phase 0 confirmed the task events' shapes on 2.1.325, with caveats: no line marked a task `ambient`, and a `task_notification` carries no `task_type`, so a task's type comes from its `task_started` or a task list. 2.1.325 also prints a `task_updated` line, which the adapter does not read; it always came beside an ended `task_notification`. No run showed a task a subagent started, a fold, a tool step that ended the turn, a held turn, a Monitor watch's event or a follow-up wait, so what the rule does with them rests on the reading of 2.1.325's code alone. Since newer versions run unconfirmed, the tracking still fails closed: a shape it does not expect keeps a turn open longer, within the limits.
- A `task_notification` removes a task only when it says the task ended. One with no status, or another status, changes nothing.
- A `background_tasks_changed` list adds the tasks it lists and removes those it marks ended or `ambient`. It never drops a task only because the list leaves it out. A listed task that is not a background command and has no id the adapter can read keeps the turn open until a later list no longer has such an entry.
- A task with no `task_type` keeps the turn open.

Apart from the limits, a Stop or a shutdown, a later `init` that fails the launch checks and output past the line bounds, a turn ends while a follow-up turn could still come in only three ways: `claude`'s own exit, which comes once it has nothing left to run unless it crashes; the follow-up wait, once every awaited task's end was seen and nothing else holds the turn; and the end-of-turn rule itself, when nothing awaits the turn still to come, as when a subagent's own command or watch has yet to resume it, or a held background command's notification has yet to get the turn owed to it (above). The wait ends one too early only when `claude` starts the follow-up turn later than the grace allows, as a `UserPromptSubmit` hook that takes longer would make it, or only after six other turns ran in between. Its answer then does not reach the reply, and the run log's `instafy.ended_without_follow_up` line shows that the wait ended the turn. Phase 0 showed neither case.

**Every exit.** After `claude` exits, by any route, `terminate_and_confirm` runs anyway, as the isolated worker does (RA/isolated_tool_worker.rs:470-479). Background shells and helpers that the tracker has already seen die with the turn. One whose parent exits between two observations escapes (1.2). If it stayed in runtime-agent's process group, it keeps running until Desktop stops the runtime, because `claude` shares that group and `killpg` stays off. If it started a group or session of its own, it outlives that too. A group of `claude`'s own would close only the first case, as the isolated worker's does (RA/isolated_tool_worker.rs:359; RA/isolated_tool_worker/process_tree.rs:102-105). Phase 0 item 9 showed that Claude Code's Bash tool produces the second: every command runs in a session of its own (Spawn, above), so `claude` keeps runtime-agent's group. A background command keeps its shell as its parent, so the tracker sees it; a command that puts a process in the background inside its own script and exits can still escape, which Phase 0 did not try. On a successful turn that left programs running, a status step says how many the runtime stopped: "Claude Code left N programs running when it finished; Instafy stopped them." A failed or stopped turn has no such step.

**Shutdown.**
- Electron signals the whole runtime group, `claude` included (DRA/index.ts:608-647).
- While the runtime's shutdown signal is set, the lane reports no completion. It still puts back what the turn changed under another chat's page first (3.8, step 2), a change on this computer only.
- Desktop's disposition then makes the controller fail the job as `claude_code_machine_stopped` (2.9).

**runtime-agent crash.**
- `claude` stays in the group. Desktop already covers this. When the root exits, the exit cleanup that `registerDesktopRuntime` installs (DA/main.ts:1544-1588) runs `stopAndDispositionDesktopRuntime`, which signals the still-alive group and proves it gone (DRA/index.ts:571-647) before the controller disposition. The turn's `ProcessTree` dies with runtime-agent, so a descendant that left the group survives (1.2), every command Claude Code started among them, unless `claude` stops it on Desktop's signals. No Desktop change is needed, and Codex's tool processes are covered the same way.
- The disposition fails the job as `claude_code_machine_stopped` (2.9). If the controller cannot be reached, the lease lapses, the job is never leased again, and the sweep fails it.

**Sleep.**
- Heartbeats stop, and the lease lapses (it lasts at least 30 s, RC/agent.rs:5130). A sleep that ends before the lease expires changes nothing.
- Once the lease has expired, the job is failed as `run_once_interrupted` (2.9): by the new step in the 10 s sweep, whatever the space's activity, or by the run-once sweep if the idle release requeued it first (RC/runtime/status.rs:1690-1717).
- If the sleep outlasted the runtime's idle TTL (300 s by default, RA/config.rs:389-392), the stale-runtime sweep also stops the runtime (RC/runtime/sweeps.rs:96-107, 2200-2242), because an expired lease is not an active job (RC/runtime/stop.rs:499-520). That stop fails the job as `claude_code_machine_stopped` (2.9) only if the sweep has not failed it yet.
- On wake, the next heartbeat gets a 409, because the heartbeat refuses to renew an expired lane lease (2.9), and the stop path runs.

**Launch checks.** These read every `init` event. Claude Code documents `session_id`, `cwd`, `model`, `permissionMode` and `mcp_servers` as always present on `system/init`, so a missing field fails the turn as `unexpected_configuration`, the same as a mismatch.
- `session_id` is required and must be a UUID.
- `cwd` must canonicalize to the folder in the first top-level `init`, the launch's own. A later `init`, a follow-up's or a peer message's turn's, must still carry `cwd`, but a `cd` may have moved it: by a reading of 2.1.325's code, `cwd` is the shell's current folder, which a `cd` inside the folder moves for the rest of the session, while `original_cwd` names the folder `claude` started in and does not follow the shell. So a later `init`'s `cwd` must canonicalize to the folder or to a folder inside it, both resolved first, so neither `..` nor a link that leads out passes. A `cwd` that no longer exists, such as a folder deleted after a `cd` into it, is read through its longest ancestor that does: that ancestor is resolved, the names after it are joined to it, and the path must then be inside the folder. Each of those names must be a plain name, not `..` (a `.` counts as no name at all), and the first must be missing from the ancestor altogether, so a link whose target is gone fails. Its `original_cwd`, when it has one that is not null, must also canonicalize to the folder itself. A `cwd` outside the folder fails even when `original_cwd` names the folder. A later `init` that fails this reads "Claude Code started a later turn in another folder than this space's."
- `permissionMode` must be the mode the turn passed: `acceptEdits`, or `plan` for a `plan_only` turn (3.3, 11.12).
- `mcp_servers` must be empty.

A mismatch terminates the turn as `unexpected_configuration`. These checks detect a flag that did not take effect. They cannot undo a hook that already ran: the flags are the prevention (3.3). Phase 0 found all five fields in every `init` on 2.1.325, a follow-up turn's second `init` included, which repeats the first apart from its `uuid` and passes the checks again (item 5, B.2). Every one also carried `original_cwd`, equal to its `cwd`, since no run moved the shell. Since 2026-11-19 they also read whether `init` names the space's own Claude Code configuration (D6). That means the output style the space defines or selects, or every skill, agent and command its root `.claude` folder defines, when it defines at least two: one name alone may be the person's own. Such an `init` fails the turn as `unexpected_configuration` too. A space's hooks run before `init`, so this stops a turn after them, not before. The checks read nothing else: not the tools, plugins, `additional_directories`, `memory_paths` or `messaging_socket_path` that 2.1.325's `init` also lists (1.2, 3.3).

### 3.7 Mapping stream-json onto existing messages

The adapter (RA/claude_code/events.rs) turns Claude Code's lines into the Codex-exec-shaped events that the existing consumers read. The streaming handler is today a closure inside `run_apply_job_observed` (RA/jobs/mod.rs:8367-8393, repeated for the retry at 9274-9298), which a lane job never reaches (3.1). It moves into a function that both turns call. The `/terminal` lane writes a command step's metadata (`codex_command_execution`) without Codex (RA/jobs/mod.rs:3425-3446). It builds that metadata directly, with no `event` key, rather than an event for `extract_codex_messages`, so it is a precedent for the command step's shape only.

| Claude Code stream-json | Synthesized event | Consumer |
|---|---|---|
| `system` / `init` | None. Records `session_id` and `model`, and runs the launch checks, a later one's by its `cwd` and the folder it started in. A top-level one also counts toward the end-of-turn rule (3.6). | lane |
| `system` / `task_started`, `task_notification`, `background_tasks_changed` | None. They update the live background tasks, and keep the tasks the turn started by their `run_id` (3.6). | lane |
| `system` / `permission_denied` | None. A permission denial, counted in the turn's denials (below). | lane |
| Top-level `stream_event` text delta (no `parent_tool_use_id`) | `item.updated` `agent_message` `{id: "<message id>:<block index>", text: <cumulative>, phase: "final_answer"}` | `ReplyDraftStream` (RA/jobs/reply_draft.rs:76-140), with plain text allowed |
| A text block that a `tool_use` follows in the same message | `item.completed` `agent_message` with `phase: "commentary"`, and a draft reset (beside the restart on `stream.retry` at reply_draft.rs:77-84) | status step (`extract_codex_messages`, RA/jobs/mod.rs:21514) |
| Bash or Monitor `tool_use`, then its `tool_result` | `item.started` and `item.completed` `command_execution` `{command, aggregated_output (≤ 4,000 chars), exit_code: null, status}` | command step (21578); label from `command_activity` (RA/jobs/activity_labels.rs:1510) |
| Edit, Write, NotebookEdit | `item.completed` `file_change` `{paths relative to the folder, status}` | file-change step (21628); `file_change_activity` (1543) |
| WebSearch `tool_use`, then its `tool_result` | `item.started` (when it has a query) and `item.completed` `web_search` `{query}` | search step (21797), "Searching the web" from its start; `web_search_activity` (1538) |
| TodoWrite, or where it is absent, TaskCreate and TaskUpdate | `item.updated` `todo_list` `{items: [{text: <content>, completed: <status is "completed">}]}`, the item shape the plan step and Studio read. For the task tools, the adapter keeps the list they build and sends all of it each time. With none of these tools on, no plan step appears. | plan step (21756) |
| Read, Grep, Glob, WebFetch, Agent (also Task, its name before v2.1.63) and any other tool | `mcp_tool_call` `{server: "claude-code", tool, engine: "claude-code"}` | tool step (21675). Its label comes from a new fixed table, `claude_code_tool_activity`: a quiet label for reads and searches, the web-read label for WebFetch, the generic tool label for the rest. `extract_codex_messages` uses that table only for an item with the `engine` mark, so a Codex turn's own MCP server named `claude-code` keeps the generic label. |
| Events with a `parent_tool_use_id` (Claude Code's subagents) | The same mapping, but never a draft | steps of the same turn |
| Thinking blocks | Ignored, and not logged | — |
| Top-level `result` | Nothing streamed. 3.6 says when one ends the turn, and which one gives the summary (its `result`). One whose `origin` is a `task-notification`, with `num_turns` 0, an empty `result` and no error, ends a held turn: it never gives the summary, and the run it names is followed up at the next `result` that is not held (3.6). The `claude-code/usage` artifact sums the usage of every top-level `result` read. | completion |
| Anything else | Ignored, but kept in the run log, less what 3.6 and A.2 leave out of it | — |

Rules that apply to every row:
- **Labels** come only from the runtime's own tables (packages/runtime-contracts/src/chat_activity.rs:1-13). New labels go into `chat_activity_fixtures.json`, so the runtime, the controller and Studio all check them.
- **Step metadata stores the synthesized event**, for example `"event": event.clone()` at RA/jobs/mod.rs:21666. Events therefore carry only relative paths, bounded output and redacted strings. A path outside the folder shows as "outside this space".
- **The reply** is the `result` of the top-level `result` that 3.6 takes the reply from: the latest one read that 3.6 lets be the reply, such as the person's own turn's or a subagent's follow-up's. It is redacted, with the folder prefix made relative. Instafy appends nothing to it. The notes that a Codex turn appends to its reply (held pages and not-saved files, RA/jobs/mod.rs:10505-10506) become separate status steps instead.
- **Notes.** Every status step the turn sends as a note of its own carries `"presentation": {"placement": "reply_note"}` in its metadata: what stayed on this computer and what its save left out (3.8), a save that failed after a good run (D-C/D-V), permission denials and programs stopped (3.6). The controller keeps a runtime's step metadata under `details`, so the hint arrives as `details.presentation.placement`, and Studio shows such notes as plain lines under the reply (5.7). The hint is generic: Studio's core reads it, never the lane's `claude_code_*` kinds.
- **Permission denials** come from what Claude Code reports: the `permission_denials` of every top-level `result` read, since by a reading of 2.1.325's code each lists only its own result's (Phase 0 item 5, B.2), and its `system/permission_denied` lines, combined so that a tool call counts once. When no `result` carries `permission_denials` and no such line came, they come from tool results that report a denial. They produce a note, "Claude Code skipped N steps that need your OK…", whose metadata keeps the tool names (`tools`); Studio shows the sentence. The turn still succeeds.

### 3.8 Saving files

A turn that works in a folder of its own, on a computer that runs turns at once, saves by merging into the space's folder instead (11.23). What follows is the save of a turn in the space's folder.

Only a successful run saves. Success means exit 0 and a `result` whose `is_error` is not true, both read as the end-of-turn rule in 3.6 says: exit 143 after the runtime's own SIGTERM counts as 0, and when `claude` exits by itself during the follow-up wait with 0, or with 1 after a last `result` that was an error, the `result` alone decides; any other exit during that wait fails the turn. A held turn's `result` that no later `result` answered, after Claude Code refused a request for the plan's limit, fails the turn as `plan_limit` (3.6). This matches the Codex lane (RA/jobs/mod.rs:10374-10462).

1. `checkpoint_files_with_status_delta(&folder, before, &[])` (19720-19734). It already drops reserved and unpublishable paths (19750-19757). With no reported files, it returns an empty list when the baseline is missing or the final `git status` fails or hits its 10 s timeout (19725-19731; RA/jobs/workspace_change_detection.rs:19). So a turn whose baseline could not be read (3.1, step 5) ends before spawning, as a pre-turn refresh that refuses saves does (3.1, step 3), and a folder with no repository never gets this far: the pre-flight refuses it (3.9, D-A). When only the final read fails, the lane adds a note saying the turn's changes stayed on this computer and were not saved, rather than ending as if nothing changed: "Claude Code's changes stayed on this computer and weren't saved to the space: Instafy couldn't read what changed in this space's folder." (kind `claude_code_changes_not_saved`, reason `status_unreadable`). To tell that case from a turn that changed nothing, the lane reads the final status itself with the same two pieces, `collect_git_status_porcelain` and `status_delta_files_for_checkpoint`.
2. `held_pages.leave_out_held` (10384). Before any of this, once `claude` has exited and whether or not the run succeeded, a turn the runtime's shutdown ended included, `held_pages.put_back(&folder, before, TurnSteps::of_events(&folder, &events))` puts back what the turn changed under another chat's page, as the Codex turn does (8484-8498). `held_pages.artifact()` (10492) joins the artifacts.
3. **The lane filter.** Drop every path with a `.claude` segment, every `CLAUDE.local.md` and the `.mcp.json` at the folder's root, all compared as a Mac's folder compares names: ignoring case, as `is_reserved_path` does because macOS folders are case-insensitive (packages/origin-http-server/src/paths.rs:4-6), and beyond ASCII too, since APFS also opens `.mcp.jſon` (with a long s) as `.mcp.json`. The comparison is Unicode's canonical caseless match: NFD, then default case folding, then NFD again. The first two are Claude Code's per-person files, and a `.claude/settings.json` saved into the space would carry hooks onto teammates' machines. A saved root `.mcp.json` would offer them MCP servers to run and, like a saved `.claude/` path, would make the pre-flight (3.9) refuse every later lane turn in the space. Also drop every changed file whose name or content holds a token: `sk-ant-`, ignoring ASCII case, followed by at least 20 of `[A-Za-z0-9_-]` and not preceded by a letter or digit. A name is checked before the content, so a deleted file whose name holds one stays off the save too, and its path never reaches `apply/files`, `origin/apply` or a stopped turn's report. Name each such file in the not-saved status step, with the token replaced. The publish policy matches file names only (packages/origin-http-server/src/publish_policy.rs:108-129), so without this a token that Claude Code or a tool wrote into an ordinary file would be stored in the space and reach every teammate's checkout. A bare mention of the prefix does not count, so code and documents that only name it still save, as this repository's do (RA/jobs/card_text.rs:1153, RA/jobs/skill_declaration.rs:845).
4. `commit_to_hosted_origin`, with the verified workspace token (10404-10419). **A save that fails after a successful run fails nothing (D-C/D-V).** The reply is delivered with the note "Claude Code's changes stayed on this computer and weren't saved to the space." (kind `claude_code_changes_not_saved`, reason `save_failed`, with the files' paths, tokens replaced). The redacted error, with its causes, goes in an `origin/apply-error` artifact. `apply/files` then lists nothing, since nothing was saved, so Studio's files card and Undo offer nothing. A Stop that refused the save still ends as a stopped turn, as today.
5. `preview_pictures::reload_and_picture_turn_sites` (10464-10472). There are no page cards in v1, because `page_cards::post_missing_cards` (10474-10482) reads Codex events.
6. Status steps that list what stayed on this computer and what was not saved. Like every note of the turn, they carry the `reply_note` placement (3.7).

`JobExecution` is returned with:
- `provider: "claude-code"`;
- `messages_streamed`, set as the Codex turn sets it: true only if every streamed step reached the controller (RA/jobs/mod.rs:8586-8587). Otherwise the executor posts the steps again (RA/agent.rs:1759-1779);
- the lane conversation state;
- the artifacts `apply/files` (the saved files with folder-relative paths, built as `build_codex_artifacts` builds it, RA/jobs/mod.rs:21202-21223, with `metadata.provider: "claude-code"`), `origin/apply`, `claude-code/usage` and a bounded `claude-code/run-log`. Never a `codex/run-log`. Studio's file list and Undo read `apply/files`, and so does the stopped-turn report when a Stop refuses the completion (RA/agent.rs:1825-1835).

A failure or timeout saves nothing; its changes stay in the folder, as after a failed Codex turn. A Stop sends the stopped-turn report. The lane filter applies to lane saves only (D21). git-service's deny list stays reserved for build output (packages/git-service/src/policy.rs:20-42).

### 3.9 Refusals before spawning

`LaneJob::of` runs in the pre-run refusal (3.1) and again when the turn starts. It covers every check below that needs only the job and the captured grant. The workspace token's verification, the folder pre-flight and the per-turn probe run inside the turn instead (3.1, steps 2, 4 and 6): the pre-flight needs the refreshed checkout, and the token and the probe are checked where the turn uses them. The job fails without starting `claude` unless every one of these holds:

- **Grant and probe:** the grant was captured, and the per-turn probe says ready.
- **Job shape:**
  - `engine == "claude-code"` and `lease_attempts == 1`;
  - `proxy`, `controller_token`, `grants`, `grant_token` and `credential_id` are absent;
  - `workspace_token` is present and verifies.
- **Person and mode:**
  - `payload.user_id` equals the granted `INSTAFY_CLAUDE_CODE_USER_ID`, the agent's owner (11.5);
  - `metadata.execution_mode` is absent, `apply` or `plan_only` (11.12), read as the job loop reads it for any job; any other mode, such as `approval_required`, is refused. The payload's top-level `executionMode` is the workspace mode, `shared_write`, or `shared_read` for a `plan_only` turn (2.5), and is not read. The job loop runs a lane job of either mode, and the turn passes its mode to Claude Code (3.3).
  - the write scope, wherever the job loop reads one (`writeScope` or `write_scope` in the metadata, its agent's or its collaboration's), is absent, `unscoped` or `read_only` (11.12); the strictest decides. A `read_only` scope, which the controller writes for each target of a multi-agent send without write intent, runs the turn read-only, as `plan_only` does. Any other scope, such as `owned`, `write`, `write_scoped` or `coordination_required`, is refused, uncoded: nothing can hold Claude Code to part of the space's files.
- **What Claude Code cannot take** (11.4), as a backstop for dispatch's refusals; none of these is present:
  - a browser turn's markers: `browserTransport` or `browser_transport` with any value, a Shared Browser page (`browserPageId`, `browser_page_id`), or a hand-back's keys (`browserHandBack`, `browser_hand_back`, the top-level `browser_hand_back_reads_note`);
  - a team plan's markers: `multiAgentPlan` or `multi_agent_plan` (a lead's or a worker's role), `workerInputRouting`, or `plan_seed` (in the metadata, or `plan_seed` and `planSeed` at the top level);
  - attachments.

  Version 2 reads no mark of who started a turn (11.4): `input.kind`, an automation's or a space review's stamps, the evaluation marker, `retryOfMessageId`, `goalContinuation`, `dispatchContent` and the queue's keys all pass. An evaluation's instruction is already in `prompt_text` (11.10).
- **Prompt:** non-empty, at most `CLAUDE_CODE_LANE_MAX_PROMPT_CHARS` (new, the same value G5 enforces, since dispatch has no prompt limit today), and not starting with `/` once leading whitespace is trimmed, as the runtime reads its own slash commands (RA/jobs/mod.rs:3124, RA/jobs/git_sync.rs:20).
- **The folder pre-flight**, run on the checkout after the pre-turn refresh. Its git commands read `.instafy/.git`, the repository the origin saves to, with the folder as work tree whenever that exists (`canonical_git_args`, RA/jobs/mod.rs:5319-5332; packages/origin-http-server/src/git.rs:634-646), otherwise the folder's `.git`. `workspace_git_args` reads a top-level `.git` first (RA/jobs/mod.rs:5315-5317, 19484-19491), which in a folder that has both is not the repository the origin saves to. Each command runs as `workspace_git_command` runs git, with hooks and fsmonitor off (19501-19515). A git command that fails refuses the turn as `preflight_failed`. A folder with neither repository (a Desktop folder with no `.git` of its own, when the controller advertises no git remote, docs/Architecture.md:41) is refused at the pre-flight's start, before it reads anything, as `preflight_failed` with the first line "This space's folder on this computer has no git repository, so Instafy couldn't tell what a turn changes." (D-A): nothing there records what a turn changes, so no turn could save or say what it changed.
  - **A space's own Claude Code configuration is allowed (D6).**
    - Since 2026-11-19 the pre-flight no longer refuses tracked `.claude` paths, or a `.claude` entry or `.mcp.json` at the root. The flags keep them out of the turn, and the launch checks stop a turn whose `init` shows them loaded (3.6).
    - This also ends the refusals of `.claude/` files that the person's own sessions or a tool make: `.claude/settings.local.json`, Claude Code's worktrees, or a durable `CronCreate`'s `.claude/scheduled_tasks.json`.
    - The lane filter still keeps `.claude/` out of every save (3.8).
    - The import check below matches `CLAUDE.md`, `CLAUDE.local.md` and `AGENTS.md` as a Mac's folder matches names, as the lane filter does. Claude Code opens a root `AGENTſ.md` (with a long s) as `AGENTS.md`, so the root's memory files are looked up through the folder itself, which opens a name as Claude Code will, and named by the entry the folder holds.
  - **Imports (`unsafe_import`).** Check every tracked `CLAUDE.md`, `CLAUDE.local.md` and `AGENTS.md`, those at the folder's root whether tracked or not, and every file they import, followed recursively with a bound. From v2.1.277 Claude Code reads `AGENTS.md` as project instructions, at the root and in subdirectories, and expands its `@` imports. No path that a word after an `@` could import, anywhere in such a file, code, HTML and comments included (below), may be in the home folder (`~/…`), be absolute below an entry the filesystem's root holds, lead out of the folder to anything but a folder above it, resolve outside the folder after following symlinks, or resolve, after following symlinks, to an existing file that git does not track. An untracked or ignored file such as `.env` exists only on this computer, because the publish policy never saves it (packages/origin-http-server/src/publish_policy.rs:110-123). So a teammate's `@.env`, or an import of a tracked symlink that points at it, would put the person's own secrets in front of a turn whose reply everyone reads. This closes only the import route: Claude Code's own tools can still read such a file when a teammate's words ask them to (end of this section). The seeded CLAUDE.md imports `@AGENTS.md` and `@INSTAFY.md` (packages/runtime-agent/assets/instafy/CLAUDE.md:1-2), which teammates can edit, so the walk must follow those imports too.
    - **Paths outside the folder.** Claude Code reads `~` as the home folder only before `/`, so the pre-flight reads any other `~…`, such as the version range in `zod@~3.22.4`, as a relative path like any other. Absolute paths and paths out of the folder have their `.` and `..` read as written, as Claude Code resolves a path. Of an absolute path, only the root's own entry is looked up, by the path's first name as written and in NFC, the form Claude Code gives every path it resolves. A path whose first name the root does not hold names nothing, so a path alias such as `@/components/ui/button` passes, and so does `@/` alone, while `@/etc/hosts` and `@/components/../etc/hosts` are refused. A path out of the folder that ends at a folder above it, such as `@..`, names a folder, which loads nothing; any other, such as `@../README.md`, is refused without a lookup. Nothing deeper outside the folder is looked up: every member can read a refusal's text through the message history (5.5), so a deeper lookup would tell them which paths exist on the person's computer, and looking up a path a teammate wrote can mount a network share (`/net/<host>`), raise a macOS privacy prompt or reach a per-process path such as `/dev/fd/N`, which runtime-agent sees otherwise than `claude` does.
    - **Instafy's own seeded files (D-B).** The untracked rule does not apply to the root `AGENTS.md` and `INSTAFY.md`. The Desktop scaffold writes them and commits them only into a new or seed `.instafy/.git`, so in a folder whose repository is the person's own `.git` they are untracked, and every turn would otherwise be refused. The exemption holds only when an import resolves to the very file the root holds under one of those names (compared as the folder compares names), a regular file and never a link, and never because of the name the import was written with. The pre-flight finds those files once, from the root's entries as they are when it starts. Every other rule still applies to them, and their own imports are walked with every rule, the untracked one included.
    - **A memory file that is a link** counts as an import of its target. It must resolve inside the folder to a tracked file or to one of those seeded root files; otherwise the turn is refused as `unsafe_import`, for example "AGENTS.md links to .env". A target outside the folder is named only as "a file outside this space", since its path can name the OS user. This also refuses the person's own root `CLAUDE.local.md` that links out of the folder.
    - **What counts as tracked.** A file counts as tracked when git's index lists its path or, where the index spells a name otherwise than the folder does, lists a path the folder reads as the same name whose own folder entry is that file. A tracked link to the file never counts: on a case-sensitive folder, a teammate's tracked link `Credentials.json` that points at the person's untracked `credentials.json` leaves that file untracked, and an import by either name is refused.
    - **Where an import resolves from.** A file's imports are resolved from the path that brought the file in, as written, and from the file's own place once links are followed, since Claude Code may resolve either way. Either reading that is unsafe refuses the turn.
    - **How imports are read (D-L).** Not as Markdown. One pass over the file's text finds every path Claude Code could import from it, and more, so code spans, code blocks, HTML and comments are read like any other text:
      - A carriage return, alone or before a line feed, ends a line, as Claude Code reads it.
      - Every `@` starts a word, whatever comes before it, since in Claude Code's reading a word also starts where a Markdown token starts, and a token can start anywhere. An email address or `pkg@1` gives a word too; one that names nothing, or a folder, loads nothing.
      - A word runs to white space as JavaScript reads it (U+FEFF is white space, U+0085 is not), or to a backslash that escapes no space, so `@docs\notes.md` gives only `docs`, as it does for Claude Code. An escaped space (`\ `) is part of the word.
      - Its candidates are the word and each part of it from its start up to an ASCII punctuation character, without that character and with it, each with its escaped spaces read as spaces: a Markdown token can end there, and Claude Code cuts a path at its first `#`.
      - A word that stops at `\[` or `\]` is read again with them as brackets: in a link's text, Claude Code's Markdown reads them as `[` and `]` before it reads the words, so `[@x\]/../.env](u)` imports `.env`.
      - Each word is also read with its HTML comments removed, once with each comment closing on the line of the word's `@` and once closing anywhere, as Claude Code removes the comments of an HTML block that opens with one: `<!-- a -->@.e<!-- b -->nv` imports `.env`.

      A refusal names, for each word, the longest of its candidates that may not load, such as "AGENTS.md brings in @x]/../.env". The reading was checked against the import loader of Claude Code 2.1.321, whose Markdown keeps text as written; a Claude Code that decoded entities such as `&amp;` before reading words would need it checked again.

      It is stricter than Claude Code, which skips code, needs white space or a token's start before an `@`, and imports one path for each word. So a memory file can refuse every turn in the space with words Claude Code never imports (D-L): a path the rules above refuse, written in code or after other text, such as `curl -d @/tmp/body.json`, `cat @../README.md` or a `@~/components` path alias in a code block; and a part of a word, such as `.env` in `@.env.example`, which refuses every turn of anyone with an untracked `.env`, though Claude Code reads only `.env.example`.
    - **What reading may cost.** Each character a word reading scans, and each byte of each candidate, is spent from a budget of 16 per byte of the file plus 4 MiB. An ordinary file costs a few per byte, and the allowance lets a short file's few long lines be read, such as minified JSON in a code block, where each `@` starts a word that runs to the line's end. A file built to cost more, with words cut in many places or each starting inside the one before, is refused as `preflight_failed` ("… has too many @ imports for Instafy to check what it brings in.") rather than read in part. So is a file with a word of more than 4,096 characters ("… has an @ import too long for Instafy to check what it brings in."): Claude Code resolves `..` as written, so a word of any length can name a short path (`@aaaa…/../.env`), and a word is never cut short.
    - **Bounds.** Imports are followed 5 deep, as Claude Code follows them. Each file is read once, by its own path with every link followed, however many paths reach it, and its imports are resolved from each of them. More than 512 files to follow, a memory file over 1 MiB, or more than 20,000 candidates to resolve in one pre-flight refuses the turn as `preflight_failed`, the last with "This space's CLAUDE.md and AGENTS.md files have too many @ imports for Instafy to check what they bring in."; both counts take a file once for each path that reaches it.
  - **Links (`unsafe_link`).** No tracked symlink (mode 120000 in `git ls-files -s`) resolves outside the folder.
  - **Deadline and Stop.** The whole pre-flight has 60 s, of which its git command may take 30. A folder it cannot check by then is refused as `preflight_failed` ("Instafy took too long to check this space's folder."). A Stop while it runs ends the turn at once, as a Stop before the spawn does: a lost lease, with no completion and no report, and the job's locks are released, so the next turn on the computer runs. Either way its git command is killed, and the work left on its blocking thread stops at its next file or link. The runtime's own shutdown signal does not end it: it runs on to its end or its deadline.

  The pre-flight keeps a teammate's settings, hooks, MCP servers and out-of-folder imports from loading. It cannot keep a teammate's words in a file Claude Code reads (`AGENTS.md`, a README or code comments, which it opens as ordinary files) from steering it within what the person's own Claude Code allows. Claude Code can read this folder's untracked files, such as `.env`, without asking, and put them in a reply everyone reads or in a file the save publishes. It can also run repository code through the person's allow rules or hooks (`npm test`, or a formatter hook that loads `eslint.config.js`). So the limit that a teammate's files cannot make the person's Claude Code run their code or leak private files holds only partly. Codex turns on the same computer already have this exposure, with full access (RA/codex.rs:13630-13632). As the owner decided on 2026-11-13 (1.2), v1 documents this as how Claude Code behaves in a folder that others write to, and it is not a release gate. The consent dialog (4.2) states it in plain words. The option that narrows it is to allow the lane only in spaces where only the sender can write. That narrowing would still leave text that others wrote earlier, or that came with an imported repository.

---

## 4. Desktop

### 4.1 Finding the binary

**The feature module.** A typed Desktop feature module (new, DA/claudeCode/) is registered in `APPLICATION_DESKTOP_FEATURE_MODULES` (DA/publicDesktopFeatureManifest.ts:3-4, empty before the lane). The renderer calls its methods through the existing `instafy:desktopExtensionInvoke` (DA/main.ts:2864-2874; registry in DA/desktopExtensionRegistry.ts). It adds no IPC channel of its own. Today a method receives only the renderer's `payload` (DA/desktopExtensionRegistry.ts:10-12; DA/main.ts:2868-2872), and `readConfig`/`writeConfig` are private to DA/main.ts (479-493). So the registry gains a host context that main.ts passes with every call: the user id of the session read from the calling top-level frame (`resolveVisibleSupabaseSession(event)`, DA/main.ts:203-229, checked as at 931-933), the trusted controller origin, and a consent store. A user id in the payload is never a key, as for the Personal Browser (DA/personalBrowserIdentity.ts:159-161).

**Whose record: a trust assumption.** The check at 931-933 decodes the session token's payload and compares it; it does not verify the token. So Desktop trusts the Studio page's session as the key of the local consent record. Script running in Studio's top frame (main.ts refuses subframes) could name another Instafy user of this OS account, then learn whether that user turned the lane on and the path, remove that record without a dialog, or, if the person confirms a native picker or a consent dialog that names an email the page chose, create or retarget it. Nothing more follows. A grant resolves only for a runtime's bound user, whose token the controller verified when it minted the runtime token, so no turn, grant or credential is reached, and such script already holds the person's own session. Attesting the session through the controller before a write, as the Personal Browser does (DA/personalBrowserIdentity.ts), is a follow-up.

**Methods:**
- Every method answers `{supported, found, path?, consented, problem?, candidatePath?, candidateProblem?, shellSetting?}`. Studio drops fields and values it does not know, so a Desktop and a Studio of different ages still work together, and the older side just says less.
  - `supported` is true only on macOS in v1 (D18), and elsewhere the module grants nothing (4.3).
  - `found` holds exactly when there is a `path` and no `problem`.
  - `problem` is a validation code (below), `not_found`, or `shell_setting_unusable`, with `shellSetting` naming the variable (`CLAUDE_CONFIG_DIR` or `NODE_EXTRA_CA_CERTS`) and never its value.
  - While a consent record exists, `path` and `problem` are the record's, whatever the method, so a change the person kept from being made (4.3) never shows as made, and a find that is not in use never shows as in use. What the last Find or Locate turned up shows beside it as `candidatePath`, with its own `candidateProblem` (a validation code, or `not_found` for a Find that found nothing), when it is another program. The program in use shows there too, with no `candidateProblem`, when Find's login shell answered with values that pass while the recorded ones no longer do, and Find turned up that program or no program at all, as when the shell's `claude` is an alias or a function (below). A Find that turned up another copy, from the login shell or from the usual install folders it checks when the shell names no path, shows that copy instead, with its problem if it has one, and renews nothing. A Find whose login shell gave no answer (a timeout, the output cap, missing markers, a shell /etc/shells does not list, or one that fails to start) read no values, so it never offers new ones; a copy it finds in the usual folders shows only when it is another program.
  - The path is shown only on this computer and is never sent to the controller. No method returns a login-shell value, apart from a login's folder (11.19), which is shown only on this computer as well.
- `status`, which is read-only: it runs only after any consent change before it has settled (4.3).
- `detect`.
- `locate`: a file picker. Without a Find for this account in this Desktop session, it runs the login shell as `detect` does, so the grant carries the person's PATH and D26 values; a shell that fails leaves them empty, as for Find. While the lane is on, a usable pick changes the path in use at once, with no second dialog, since the person chose the file in a native picker, and the runtime is replaced as for any consent change (4.3). A pick of the program in use keeps the last Find when it turned up that program, or no program while its login shell answered, since its login-shell values may be what the record needs, and drops any other Find. A pick Desktop can't use changes nothing.
- `enable`: the native consent dialog (4.2). With no record, it confirms the latest Find or Locate. While the lane is on, it confirms only what the answer offers: another program, or new values for the program in use, which it records as that program with the Find's PATH entries and D26 values. The dialog lists the program and the values, as for any consent; the PATH entries go only into the record. Otherwise it confirms the record as it is. It refuses without asking when the program or a login-shell value fails its checks.
- `disable`.

**`detect`.** It runs when the person clicks. Packaged apps get the GUI PATH, and nothing in DA or DRA resolves a login-shell PATH (DRA/index.ts:849-853 passes Electron's environment as it is). So `detect` runs the person's login shell once:
- the shell comes from `os.userInfo().shell` and must be listed in /etc/shells;
- it is invoked with `-ilc`, printing `command -v claude`, `$PATH` and the values of `CLAUDE_CONFIG_DIR`, `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY` and `NODE_EXTRA_CA_CERTS` (D26) between markers;
- with a minimal environment (`HOME`, `USER`, `SHELL`, `LANG`), cwd set to `HOME` and stdin ignored;
- with a 10 s timeout and a 64 KiB output cap.

Only an absolute path counts: an alias or a shell function prints something else and is treated as not found. The PATH and D26 values such a shell printed are still its answer.

If that fails or names no absolute path, `detect` stats these candidates and reports only what it finds: `~/.local/bin/claude`, `/opt/homebrew/bin/claude` and `/usr/local/bin/claude`. These locations are unverified. Nothing under `~/.claude` is a candidate, though the person can still pick any file with Locate.

**Static validation.** Desktop never runs, opens or hashes the binary. It checks that:
- the realpath is a regular file and executable;
- it, its directory, the chosen path's own directory and every symlink on the way are owned by the user or root;
- none of them can be written by anyone else, apart from the `admin` group (the rule in 3.2);
- it is not inside the workspace root, a per-project folder (`config.projectWorkspaceDirs`, DA/main.ts:3039), the app bundle or `~/.instafy`.

Desktop stores the symlink path, not its target, so Claude Code's own updates keep working. runtime-agent validates the path again (3.2).

It checks the D26 values the way runtime-agent does (3.2), because the runtime refuses the whole grant as `binary_unsafe` for one value that fails, and Studio could then only blame the program. A `CLAUDE_CONFIG_DIR` must be a directory and a `NODE_EXTRA_CA_CERTS` a regular file. Each must be an absolute path whose links, followed one component at a time, are owned by the user or root; its target must be owned by the user or root and writable by nobody else, with no `admin` group allowance; and it must not be in a folder Desktop owns, as written or resolved. Desktop checks them at `detect` and `locate`, at `status`, the record's own values included (so a CA file deleted after consent is named precisely), and at `enable`, before the dialog and the write. A value that fails gives `shell_setting_unusable`.

Desktop never opens anything under `~/.claude` and never touches the keychain.

### 4.2 Consent

Version 2's consent text is in 11.13.

`enable` shows a native `dialog.showMessageBox` from the main process. Studio's web content can ask for it through `instafy:desktopExtensionInvoke`, but it cannot answer or fake it. The dialog is for the host context's verified user (4.1) and names that account by its email, so the session read (DA/main.ts:195-199) also returns `user.email`. The text:

> **Use Claude Code on this computer for {email}?** When you choose Claude Code for a message in Instafy, Instafy Desktop starts the `claude` program on this computer, signed in the way you signed in to it yourself, to carry out that one message. It runs under Anthropic's current terms, and that sign-in may bill your Claude plan or your own API or cloud account. Only your own Instafy account can start these turns, one at a time. Instafy gives Claude Code your message exactly as you wrote it and adds nothing. Everyone in the space can read the steps it takes and its reply. Claude Code uses your own Claude Code settings, including what you've allowed it to run without asking, except that it changes files without asking, whatever your own setting says, in this space's folder and in any other folder your Claude Code settings let it work in, and skips anything else that would need your OK. It can also write to Claude Code's memory for this folder, which your later Claude Code sessions here load, in Instafy or in a terminal. What others wrote in this space's files can steer it within those settings: it may copy files kept only on this computer, such as `.env`, into its reply or into files saved to the space, run the space's code through commands or hooks you've allowed, and put their words into that memory, where your later sessions read them. Instafy never reads, stores or sends your Claude sign-in. Only turn this on if the Claude account signed in on this computer account is yours.
>
> Buttons: **Use Claude Code** / **Cancel**

The consent record is `{binaryPath, pathEntries, env, consentedAt, osUser, consentVersion}`, where `env` holds the D26 values `detect` found and `consentVersion` the version of the text it was given for (2 since version 2, 11.13); the dialog lists them below its text. It lives in Desktop's own config (`readConfig`/`writeConfig`, DA/main.ts:479-493), keyed by controller origin and Instafy user id. It is never sent to the controller. Turning it off removes the record.

As built, the dialog's text is plain (the backticks above are this document's), it lists the program ("Program: …") and the login-shell values ("From your login shell: …") below the text, and Cancel is its default button. Desktop never shows it for a program or a value that fails its checks (4.1).

Since 2026-11-18 the text also names the two places Phase 0 found a turn, steered or not, changes without asking (B.4). It can write Claude Code's auto memory for the folder, which the person's later Claude Code sessions there load, in Instafy or in their terminal (1.2, 3.3): "It can also write to Claude Code's memory for this folder…", and the steering sentence ends with what a teammate's words can do there. And it edits files in any directory the person's own Claude Code settings add (`permissions.additionalDirectories`) as it edits the space's folder (3.3): "in this space's folder and in any other folder your Claude Code settings let it work in". Phase 8's wording review settles both wordings with the rest of the lane's strings (section 9). Since version 2 the record keeps the version of the text it was given for, and a record without it, or for another version, counts as not given: a person who agreed to version 1's words, which named one message at a time, is asked again before their agents' turns run on Claude Code (11.13).

### 4.3 Passing it to the runtime

**A new typed contribution.** DA/desktopExtensionRegistry.ts, which today has only `desktopExtensions` (20-22), gains `desktopRuntimeLaunchGrants: [{ id, protectedEnvKeys, resolve({projectId, controllerOrigin, instafyUserId}) → {env, localEngine} | null }]`. The Desktop shell applies these grants without knowing what product they belong to (AGENTS.md:12-13).

**When grants are asked for.** `instafy:startDesktopRuntime` (DA/main.ts:2876-3195) asks each contribution for its grant only when all of these hold:
- the start is bound to the visible session: Studio asked for ambient credentials, and `assertDesktopControllerStartSessionBinding` (DA/desktopControllerTrust.ts:72-86, called at 97) matched its token to the session read from the calling frame (DA/main.ts:931-933). The grant is for that session's user. Packaged Desktop keeps the user id in the runtime's ambient provenance (DA/desktopRuntimeActivity.ts:21-23). Unpackaged Desktop records `fixed` provenance, which has none (`allowAmbientRefresh: app.isPackaged`, DA/main.ts:940; DA/desktopControllerTrust.ts:98-100), so `resolveDesktopRuntimeControllerCredentialProvenance` (DA/main.ts:906-944, used at 2974-2983) also returns the bound user id, and the runtime record (DA/main.ts:841-850) keeps it;
- that user has consented;
- it is not a Personal Browser start, whose runtime never offers the lane (3.2). Its declared keys are still stripped, and a consent change never replaces a runtime bound to the Personal Browser.

A start that asked for fixed credentials skips the binding (DA/main.ts:928-930) and gets no grant. Granting a bound start that Desktop keeps fixed is what lets the lane run in an unpackaged build, which accepts only a loopback controller (DA/desktopControllerTrust.ts:58-62): in development against a local stack, and in a self-hosted setup that runs such a build against its own controller on the same computer. Packaged Desktop accepts only https://controller.instafy.dev (DA/desktopControllerTrust.ts:3, 49-55), so no other controller can offer the lane to a packaged build.

**Applying them.**
- `applyProtectedDesktopRuntimeEnv` (DRA/index.ts:240-283) gains a generic `launchGrants` option. It first deletes every declared key from the inherited environment, as it already does for `RUNTIME_ID` and the Personal Browser keys (250-255). Then it sets the granted values. The declared keys of every registered contribution are stripped on every start, including starts that get no grant (no binding to the visible session, no consent, another user), not only when a grant resolves.
- It runs after `childEnv` merges `process.env` and `options.env` (849-867), so neither a parent shell nor the generic environment bag can inject these keys.
- `buildRuntimeTokenRequestBody` (285-303) adds the grant's `localEngine` (2.10).
- Grants stay out of `DesktopRuntimeRestartOptions` (DA/main.ts:836-839). `resumePersonalBrowserRuntime` (1640-1668), the other path that starts a runtime, replays those options without going through `instafy:startDesktopRuntime`, so it starts without a grant.

**The granted keys:** `INSTAFY_CLAUDE_CODE_BIN`, `INSTAFY_CLAUDE_CODE_PATH`, `INSTAFY_CLAUDE_CODE_USER_ID`, `INSTAFY_CLAUDE_CODE_ENV_JSON` (the record's `env`, as a JSON object) and, since 11.19, `INSTAFY_CLAUDE_CODE_LOGINS_JSON` (each consented login's id and folder).

**Restarts.** The restart check compares grants the way it already compares Personal Browser credentials (DA/main.ts:2985-3019). Turning the lane on or off, or changing the binary path, must restart the runtime too, and nothing does that today. The check runs only when Studio calls `instafy:startDesktopRuntime`, which it does only from the Start button and the Personal Browser bridge (FE/screens/StudioLayout.tsx:2318-2345; SC/usePersonalBrowserBridge.ts:577), and registration renewal keeps the scope (2.10). So once a method of a feature module that also contributes `desktopRuntimeLaunchGrants` returns, the shell's invoke handler (DA/main.ts:2864-2874) resolves that module's grant again for the running runtime's project, controller origin and user. Only when the result differs from the grant the runtime was started with does the shell replace the runtime, as `instafy:startDesktopRuntime` would from the runtime's own start options, and it fences and asks as 4.4 describes even when the old runtime had no grant. A change that leaves that grant as it was, such as another Instafy user's, restarts nothing, and no Studio page needs to call start. Until the replacement, the old runtime keeps its grant, its scope and its capability. If the person chooses **Keep working**, the shell puts the consent store back as it was before the method ran and reports the change as not made, so Studio never shows the lane as off, or on a new path, while the running runtime still holds the old grant.
- The refusal reads "Instafy is still working on this computer, so that change was not made." Its error carries no name of its own, so that sentence is all Electron passes to the page after its "Error invoking remote method" prefix, and Studio strips a leading `<Name>Error:` too.
- The replacement starts with a session token read from the Studio window after the old runtime stopped and right before the new start, used only when it belongs to the runtime's bound user, and otherwise with the token the runtime kept, which the fence's refresh may have renewed. The token read when the method began may have expired while a consent dialog stayed open.
- A replacement that fails once the change is made, such as a start that fails, is logged, and the method's answer still returns: the change stays made, and Studio shows the space as not running on this computer, with its Start action.
- A read-only method (`status`) of such a module runs inside the runtime lock, after any consent change before it has settled, so a status read during a Keep-working question never answers with a change that is then put back.

### 4.4 Process lifetime

The process chain is Electron → runtime-agent (in its own process group, DRA/index.ts:878-887) → `claude` (in the same group) → each command `claude` runs (in a session and process group of its own, 3.6).

- **Stopping the runtime.** Desktop sends SIGINT to the group, waits 5 s, sends SIGTERM, waits 2 s, then sends SIGKILL. It proves the group is gone (DRA/index.ts:374-376, 571-647) before it tells the controller (DA/main.ts:1067-1097). That proof covers `claude` and its own helpers, not its commands, which the lane's tracker and Claude Code's own cleanup stop (1.2, 3.6).
- **Quitting.** The existing wait-for-jobs dialog applies (DA/main.ts:1099 onward).
- **Replacing the runtime.** Desktop runs one runtime at a time. A start for another space, user or credential replaces it (DA/main.ts:3020-3031), and so does a consent change that alters its grant (4.3).
  - New: when the runtime being replaced was started with any launch grant, or a consent change replaces it (4.3), Desktop first fences it (`fenceDesktopRuntimeForDrain`, 1022-1032) and reads its count of active jobs.
  - If a job is running, Desktop asks natively: "Instafy is still working on this computer. Stop it and continue?"
  - Choosing **Keep working** resumes the runtime (1034-1044) and refuses the new start.
  - If the fence call fails, the count is unknown, and Desktop asks as the quit path does (1157-1169, 1323-1331); it never replaces silently. After a user switch this is the usual case once the old user's token expires, because that token cannot be refreshed from the new user's session (DA/desktopRuntimeActivity.ts:64-79).
- **Sleep** is covered in 3.6.

### 4.5 Another Instafy user on the same OS account

- A different Instafy user replaces the runtime (DA/desktopRuntimeActivity.ts:35-62; DA/main.ts:2985-3031).
- The new user has no consent record, so their runtime gets no grant, no scope and no capability. Studio shows "Set up Claude Code on this computer".
- If that user consents, the dialog adds: "Another Instafy account on this computer account also uses Claude Code. Claude Code turns run on whichever Claude sign-in this computer account has. Only continue if it is yours."
- The runtime's person check (3.9) and the lease clause (2.4) keep each user's lane jobs off the other user's runtime.
- Earlier sessions are not resumed across users, because the runtime and the person differ (2.7).
- Instafy cannot tell whose Claude sign-in is in `HOME`. Consent is the person's statement that it is theirs.

---

## 5. Studio

Studio as built for version 2. 11.3 and 11.14 are its design; this section says how the build carries them out. Version 1's per-message choice is gone (5.6).

### 5.1 The feature module

- **The slot.** `FrontendFeatureContributions.turnEngines` (FE/features/frontendFeatureModule.ts) holds each engine as a `FrontendTurnEngineContribution`: its `id`, which is the `provider` of an agent whose AI it is and the `aiAccessMode` the controller stamps on the turns it runs; its chat wording (`presentation`); its place in the agent editor (`agentAi`); the note under a turn of the viewer's that waits (`WaitingNote`); and its Your AI row (`YourAiRow`). Claude Code's is FE/features/claudeCode/, which also contributes a Studio runtime bridge for D44 (5.3). Core code reads the engines through FE/features/turnEngineRegistry.ts and keys everything on the engine's id. It holds no Claude Code wording or logic of its own (AGENTS.md), just as the Desktop shell applies launch grants without knowing their product (4.3).
- **The manifests.** The public manifest and the one the hosted Studio is built with both list the module (D-E), because a packaged Desktop shows the hosted Studio. The hosted manifest's two release guard tests allow exactly that module: scripts/release/web/build-hosted-web.test.mjs pins the list with it, and scripts/release/web/workflow-guard.test.mjs, which forbids the string "claude" in the hosted release's files, leaves out the module's one import and its one entry in the list and nothing else.
- **Evaluation order.** What the module imports at the top stays clear of the controller client and the session, which import the application's feature composition and so the module itself. The D44 bridge needs both, so the module lists a wrapper that loads it once Studio renders (ClaudeCodeAutoStart.tsx).

### 5.2 The agent's AI

Design: 11.3.
- **The choice.** The agent editor in Your AI (SC/CredentialsSettingsCard.tsx, SC/AgentProfileModal.tsx) offers Claude Code in the agent's Provider choice, after the providers of the person's connections, for every agent, @octo included. It offers it when the runtime status of the space open in Studio says `claudeCodeLane` (2.10), read each time the editor opens, and for an agent that already uses it, whatever the status says. A person with no connection also gets Instafy AI in the choice ("No AI connected" where the server runs none), so an agent can go back from Claude Code. Without Claude Code to offer, the editor is as it was.
- **Chosen,** the editor hides the credential and model pickers and shows "Runs on your own Claude Code, on your computer. Its turns wait while your computer is off." In Instafy Desktop, on a computer where Desktop's module is supported but the person hasn't consented (4.2), it adds "Claude Code isn't set up on this computer yet. Set it up in Connections, under Claude Code on this computer." The editor's subtitle reads "Powered by Claude Code."
- **Saving.** Choosing Claude Code sends `PATCH /me/agents/:id` with `{"provider": "claude-code"}` alone: the controller clears the credential, and model and reasoning effort are not sent. Going back sends `{"credentialId": "<id>"}` for a connection, also when the pickers only show the default, or `{"credentialId": null}` for Instafy AI. A new agent that uses Claude Code is `POST /me/agents` with `provider: "claude-code"`, a handle the editor requires, and no credential or model. A save the controller refuses with 403 `claude_code_turn_not_allowed` reads "Claude Code turns aren't on for your account."
- **Where agents' AI is listed.** Your AI's list of agents names it after the agent's name ("Reviewer · Claude Code"), @octo's included. The participants drawer shows "Claude Code" in place of the model and reasoning controls, with no credential line or usage, and puts the agent under no machine of the space.

### 5.3 Waiting

Design: 11.14.
- **The line.** While a turn's run is `queued` and the controller stamped it (2.1), its row and the typing row read the engine's `describeWaiting`: "Waiting for your computer…" for the turn's person, "Waiting for {Name}'s computer…" for everyone else, and "Waiting for the sender's computer…" when the chat can't tell whose turn it is. The person is the run's `initiatingUserId`, the controller's own claim of its job's person (11.5), else the author of the prompt that started the turn, so an automation's or a goal's turn is worded for its person too. For that person, while one of their runtimes in the space reports `claudeCode.ready: false` with a `resetsAt` still ahead (a plan limit, 11.11) and none reports ready, it reads "Waiting for your Claude plan's limit to reset at {time}…", the earliest such reset in the reader's own clock. Once a computer took the turn (`in_progress`), the line reads as 5.7 says.
- **The note.** Under the typing row of a turn of the viewer's own that waits, the engine's `WaitingNote` (ClaudeCodeWaitingNote.tsx) says what makes it run. It says nothing while a plan limit holds the turn, which the line says. Outside Desktop, or in a Desktop that can't run Claude Code turns, it reads "It runs when Instafy Desktop runs this space on your computer." In Desktop, on a computer where Claude Code isn't set up, it reads "Set up Claude Code on this computer in Your AI to run it here." Where it is set up and Desktop doesn't run this space here, it reads "Start this space on this computer to run it." with a Start button, which starts the space as the connect dialog's Start does (FE/runtime/desktopSpaceStart.ts, shared with StudioLayout's dialog); Desktop asks before it replaces a runtime that has work running (4.4). Where Desktop runs this space here, it gives that computer's not-ready sentence when its Claude Code can't take the turn, and otherwise nothing, since the turn only waits for its lease.
- **Studio's own start (D44).** ClaudeCodeAutoStartBridge.tsx, a Studio runtime bridge: in Desktop, on a computer where Claude Code is set up, once the open space has a queued, stamped run whose `initiatingUserId` is the viewer, and `desktopRuntimeStatus()` says Desktop runs nothing, it starts the space on this computer, as the Start button does, and shows the same status. It decides once per visit to a space, so a runtime the person stops later is not started again, and a check cut short before it decided (the turn stopped waiting, or the person left the space) decides nothing. It never replaces a runtime, of this space or another, and does nothing when Desktop can't say whether one runs.
- **Hosted machines.** A run a turn engine runs is no hosted machine's pending work (`hasPendingRunInProject`, FE/runtime/unexpectedHostedRuntimeRecovery.ts), so a turn that waits for its person's computer never keeps a reclaimed or stopped hosted machine coming back.
- **Stop** works as for any turn.

### 5.4 Your AI's row and wording

- **The row.** "Claude Code on this computer" (FE/features/claudeCode/ClaudeCodeYourAiRow.tsx) shows only in Instafy Desktop where the module is supported (macOS in v1), and only for a viewer whose space status carries `claudeCodeLane`. It reads the lane flag and readiness for the space Desktop runs on this computer or, when none runs, the space open in Studio. Like the Instafy AI row it is not a connection, never the default, has no Make default action and never appears in the connect modal. It shows "Found at …" or "Not found", with Find, Locate…, **Use Claude Code on this computer**, which opens Desktop's consent dialog (4.2, 11.13), and Turn off. While it is on it reads "On. Your agents that use Claude Code take their turns here while this computer runs their space.", and otherwise "Off. Choose Use Claude Code on this computer to turn it on." ("Off. Choose Find or Locate… to pick the claude program, then Use Claude Code on this computer." before Desktop found a program). What the last Find or Locate turned up beside the copy in use shows as a second line, as 4.1 says, ending "Choose Use Claude Code on this computer to use it instead." or "Find didn't turn up any other copy, so this one stays in use.". The rest is as version 1 built it: a login-shell setting Desktop can't use is named, the row reads Desktop's status again after an action Desktop refused, it waits up to about 30 s for a runtime Desktop replaced after a change, it shows the runtime's readiness with a remedy, and a one-time note asks the person to sign in to Claude Code first unless the runtime reports a Claude plan sign-in. Turning Claude Code off on a computer leaves the agents' choice as it is: their turns wait for a computer where it is on.
- **Wording.** A lane surface says "Runs on your own Claude plan, under Anthropic's current terms." only when this computer's runtime status entry says `planSignIn: true` (2.10), and otherwise "Uses your own Claude Code sign-in, under Anthropic's current terms." No surface says "included", "free" or "unlimited", or mentions credits. There is no Anthropic logo: the editor and the row use a computer glyph (D28).

### 5.5 Failure and refusal messages

Rules:
- Every sentence follows docs/Chat-Activity.md:95-98. None says "upstream", "provider", "credential", "runtime", "switch", "Codex", "workspace" or "request".
- **Refusals.** A send the controller refuses because a turn it would start runs on Claude Code writes no message (11.6). `sendControllerConversationMessage` throws a `ControllerApiError` with the code and `details`, and the dispatch error path asks each engine's `describeSendRefusal` by the code alone, since no send names an engine. The sentence shows in place of the raw error row, the unsent message leaves the chat, and its words go back in the composer for the person to change and send again (useChatSubmitDispatch); attachments the send carried are not put back. A send that fails without such a code fails as any send does.
- **Failures** of an admitted turn are keyed on the controller's stamp (`claudeCode: {version: 1}`, `aiAccessMode: "claude-code"`) together with `claudeCodeFailure`, as 2.6 and 2.9 write them. A message a member records keeps `aiAccessMode` but never the stamp, so it reads as an ordinary failure. There is no "Manage AI" action. The raw text stays in its person's Details.
- Everyone but the turn's person reads only "Claude Code couldn't finish this turn on {Name}'s computer.", with "the sender's" when the chat can't tell. Their Details keep the turn's steps but not the raw text, which can name the person's own sign-in or plan. The controller still serves that text to every member through the message history (5.7), so this is presentation, not access.
- **Try again** shows on a lane failure as on any other, for everyone who views it, and the resend goes to the agent the prompt names: for the turn's person, the same agent, so to Claude Code again (11.14). Studio's automatic resend passes over lane failures, also of an engine this build doesn't know (`usesTurnEngine`), since none of their codes clears by itself within seconds. The expired-credential prompt's automatic opening ignores them too.

| Code | Sentence shown to the turn's person |
|---|---|
| `not_signed_in` | "Claude Code isn't signed in on this computer. Open a terminal, run claude and sign in, then send your message again." When the runtime's status entry says `verified: false` (2.10), it adds: "If you're signed in, this newer Claude Code may no longer let other apps use your sign-in." |
| `plan_limit` | "Your Claude plan's usage limit was reached, so this turn stopped. Send your message again after it resets." It adds the reset time when the text gives one. |
| `binary_missing` | "Instafy Desktop can't find Claude Code on this computer. Set it up again in Your AI, then send your message again." |
| `binary_unsafe` | "Instafy Desktop won't start this copy of Claude Code because other accounts on this computer can change it, or a setting from your login shell (CLAUDE_CONFIG_DIR or NODE_EXTRA_CA_CERTS) points somewhere it can't use. Set it up again in Your AI." The runtime gives this one code for both causes (3.2, D26); Your AI names the setting when Desktop finds it (5.4). |
| `unsupported_version`, `probe_failed` | "This version of Claude Code can't take turns from Instafy. Update Claude Code, then send your message again." |
| `bare_default` | "This version of Claude Code no longer lets other apps use your sign-in for a turn, so Instafy can't use it yet." |
| `turn_timeout` | "Claude Code worked past its time limit for one turn, so it was stopped. Its changes stay on this computer and weren't saved to the space." |
| `stalled` | "Claude Code stopped responding, so this turn was stopped." |
| `crashed` | "Claude Code stopped unexpectedly, so this turn ended." |
| `unexpected_configuration` | "Claude Code started with settings Instafy didn't ask for, so Instafy stopped this turn." |
| `unsafe_import` | "A CLAUDE.md, CLAUDE.local.md or AGENTS.md file in this space's folder brings in files that aren't part of the space, so Claude Code turns from Instafy can't run here." |
| `unsafe_link` | "This space links to a file outside it, so Claude Code turns from Instafy can't run here." |
| `preflight_failed` | "Instafy couldn't check this space's folder on this computer, so Claude Code didn't start." The runtime gives this code when the pre-flight cannot decide (3.9); the person's Details name why. |
| `claude_code_machine_stopped` | "Instafy Desktop stopped on your computer while Claude Code was working, so the turn ended. Send it again to run it." |
| `run_once_interrupted` | "This Claude Code turn stopped because Instafy on your computer stopped, and it won't run again. Send it again to start over." |
| permission denials (a note, not a failure) | "Claude Code skipped N steps that need your OK, since nobody can give it here. You can allow them in your own Claude Code settings." |
| steer refused | "This Claude Code turn can't take more words while it runs. Queue your message instead." (SC/sendIntentErrorMessage.ts) |
| anything else, the runtime's refusals that carry no code included (3.1, D-I) | "Claude Code stopped with an error." It adds the first line only when that line passes the Chat-Activity rule. |

| Send refusal (11.6) | Sentence shown to the sender |
|---|---|
| 403 `claude_code_turn_not_allowed` | "Claude Code turns aren't on for your account. Choose another AI for this agent in Your AI." |
| 422 `claude_code_turn_unsupported`, `browser` | "Claude Code can't use Instafy's browser. Ask an agent that uses another AI." |
| `team_plan` | "Claude Code agents can't take part in a team plan yet." |
| `attachments` | "Claude Code can't take attachments yet. Send your message without them." |
| `command` | "Claude Code reads a message that starts with / as its own command, so it wasn't sent. Start your message another way." |
| `empty` | "There's nothing to send." |
| `too_long` | "Claude Code takes messages of at most 100,000 characters." |
| `execution_mode` | "Claude Code can't take a turn that waits for your approval." |
| `write_scope`, a send whose agents would each write part of the space at once (owned paths), which a person's message naming several agents no longer is (11.22) | "Claude Code can't be held to part of the space's files while other agents write, so it can't take this turn. Send it the message on its own." |
| any other reason, or any other `claude_code_*` code (D-G) | "Claude Code couldn't take this message." |

### 5.6 What version 2 removed

The composer's per-message choice and everything that served it (D35, 11.3, 11.14): the "+" menu row "Claude Code for the next message", its token and "Don't use Claude Code", the `ComposerBridge` slot, `composerTurnEngine.ts`, ClaudeCodeComposerBridge.tsx and claudeCodeComposer.ts; the submit routing and its blocked cases; the `turnEngine` send metadata and its stripping from the send queue and stashes; dictation held for the composer's own Send while the choice was pending; the inline-completion and title-seed exclusions, and the AI-gate, credits and getting-started bypasses, that a pending choice or a claimed message got; "Send again with Claude Code"; and version 1's exclusions that kept a lane turn from Try again and from Continue after Stop. Removed with them are the sentences of the refusals and codes version 2 no longer has: `claude_code_turn_not_person`, `claude_code_turn_not_plain`, `claude_code_conversation_granted`, `claude_code_turn_active`, `claude_code_machine_busy`, `claude_code_runtime_not_ready`, `claude_code_turn_engine_unknown`, the lane's `dispatch_lane_busy` and `start_by_passed`, which runtime-contracts no longer lists either (`STOP_AND_SWEEP_FAILURE_CODES`).

### 5.7 How a lane turn looks

- **The turn row** is the same as for a Codex turn: steps from the mapped events, the streaming draft, the reply, the files card and the "kept on this computer" notes.
  - While it waits, the row and the typing row read as 5.3 says. Once a computer took it, until the first step arrives, they read "Starting Claude Code on this computer…" for the turn's person, "Starting Claude Code on {Name}'s computer…" for everyone else, and "Starting Claude Code…" when the chat can't tell whose turn it is. This line takes the place of the notice that a hosted machine is busy.
  - The turn's notes (3.7) show as plain lines under the reply and the files card once the turn is done, whether Details is open or not, but not while Instafy quietly sends a failed turn again. They stay out of Details and out of the flat message list, and never make the line read "Wrote a note". A turn that took no step still gets a row for them. Studio's core keys this on the generic hint `details.presentation.placement === "reply_note"` alone, which names no product.
- **Speaker.** The reply stays its agent's, any agent's now, with a plain-text line under the header: the turn's person reads "Ran on your own Claude Code, on your computer", and everyone else "Ran on {Name}'s own Claude Code, on their computer" (D-H). It is text, not a badge or logo (D28), and comes only from the controller's stamp, shown in the header slots (SC/AgentJobThreadPreviewLayout.tsx; SC/AssistantSpeakerIdentityPill.tsx). See D20.
  - A stamped reply whose header is hidden, such as a quiet reply in a chat of one or the same speaker again, shows the line on its own, and the read-only run trace keeps a stamped reply's header and line at every width.
  - A failed turn shows no such line, since its failure sentence already names Claude Code.
- **Details** show the model (from `init`) and the token counts, never a cost. Message stats, Copy stats and the run trace's usage badges show the model too, and count as the controller's usage row does (2.6): input is every input token, cache writes and reads included, and cached is the cache reads.
- **Teammates** get run status from the live event stream while the turn runs, because an event that names another person's private runtime is reduced to that (RC/events.rs; docs/Self-Hosted-Runtime-Security.md). They also get the streaming reply draft, which names no runtime. The steps and the reply reach them through the message history, with the failure and its metadata, and Studio chooses the wording by viewer. They can press Stop; Steer is refused; their messages never reach the turn's session.

---

## 6. Credential guard

A new module, RC/claude_material.rs, defines what is refused:
- `is_claude_secret_value(s)`: `s` contains `claudeAiOauth` or `claude_ai_oauth`, or it contains `sk-ant-`, ignoring ASCII case, with no letter or digit directly before it, other than at the start of a Claude API key (`sk-ant-api…`) or an Admin API key (`sk-ant-admin…`). That it covers OAuth access, refresh and setup tokens is unverified: Claude Code's documentation does not give their format.
- `json_contains_claude_material(v)`: walks at most 8 levels and matches any `claudeAiOauth` or `claude_ai_oauth` key, or any string leaf for which `is_claude_secret_value` holds. A value nested deeper than 8 levels counts as Claude material, so the walk fails closed.
- `is_reserved_secret_name(n)`: after `normalize_secret_name` (RC/secrets.rs:128-155), which upper-cases the name and turns spaces and hyphens into `_` (138), the name is `CLAUDE_CODE_OAUTH_TOKEN`.

A refusal is 400 `claude_credential_refused`, with the message: "Instafy doesn't store Claude sign-ins. Claude Code turns use the Claude Code signed in on your own computer."

| Where | Rule |
|---|---|
| `insert_user_credential` (RC/credentials.rs:226-376), the one sink for stored model credentials: the Codex upload through `classify_auth_json` (2800-2846), and device login | Refuse when `authJson` holds Claude material, in two places: in `create_my_codex_credential` before `classify_auth_json` (2054), which would otherwise answer a `claudeAiOauth` body with its own 400 (2843-2845); and in `insert_user_credential` before sealing (248), which device login also reaches. Today `classify_auth_json` accepts any non-empty `OPENAI_API_KEY` and any `tokens.access_token`. A stored access token that is not a JWT and has no `last_refresh` is always due for refresh (2526-2537) against OpenAI's token endpoint (:50), so a Claude refresh token would be sent to OpenAI. |
| `decode_authoritative_credential_payload` (3065-3075), the decrypt that every lease, refresh and probe goes through (key rotation also opens every row, RC/credential_rotation.rs:366 and 542, but only to count it or seal it again, and stays unchanged) | Errors on Claude material. Rows stored before the guard are then never leased to the proxy (2291), refreshed or probed. An optional admin script revokes them. |
| Project secret create: `normalize_secret_name` (128-155, called only at 524). Create and update: `normalize_secret_value` (173-184, called at 526 and 680) | Refuse reserved names at create, and Claude values under any name at create and update. An update carries no name (`UpdateProjectSecretBody`, 76-83), so `update_project_secret` (657) also loads the row's name and refuses a new value for a secret whose name is reserved. |
| Secret delivery: `agent_secrets` grants by handle and by id (RC/secrets.rs:1364-1470) | Skip rows with a reserved name or a Claude value, logging only the secret's id and name. Lane jobs get nothing at all (2.5). |
| The GitHub import's project-token fallback (RC/imports.rs `load_project_secret_value_by_name`), which sends a stored `GITHUB_TOKEN` or `GH_TOKEN` to GitHub when the import has no other token | Treat a value that holds Claude sign-in material as absent, logging only the secret's id and name. The import then tries the next name, then public access, as `agent_secrets` skips rather than fails. Added as built: the design's first list missed this reader. |
| Device login providers (`start_device_auth` match, RC/device_auth.rs:1249-1290; routes at 232-237) | Stay `codex` and `github`. A test pins the list. |
| Publish (`is_secret_path`, packages/origin-http-server/src/publish_policy.rs:110-129) | `.credentials.json` joins the secret file names. Deleting such a file stays allowed (104-106). |
| Desktop and runtime sources | A static test checks that DA, DRA and RA never contain `.credentials.json`, `claudeAiOauth`, the keychain service name Claude Code uses, or `security find-generic-password`. |
| Runtime registration | `claudeCode` is rebuilt from known non-secret fields only (2.10). |

**Behaviour change.** As the owner decided on 2026-11-12 (D23), the guard refuses only Claude sign-in material. That is a narrow change, not a breaking one: a Claude API key or Admin API key stored as a project secret under any name but `CLAUDE_CODE_OAUTH_TOKEN`, for example `ANTHROPIC_API_KEY` for a chatbot preview, keeps working for every Codex job and app, as today. The guard does stop delivering Claude sign-in material that is already stored. Before the guard ships:
- A read-only admin script, run server-side with the credential key, counts per space the secrets the guard will stop delivering: reserved names, and values that `is_claude_secret_value` matches under any name. It prints space ids, secret names and counts only. As built it is a Cargo example, packages/runtime-controller/examples/claude-material-census.rs, which compiles RC/claude_material.rs itself so that it counts exactly what the guard refuses; its header says how to run it, and plain `cargo test` runs its own tests.
- The release notes say so.
- `list_project_secrets` (RC/secrets.rs:353-508), which today returns no value, decrypts each active row in the controller and adds `refused: true` when the name is reserved or the value is Claude material. The space's Secrets settings mark each such secret "Instafy no longer stores Claude sign-ins; remove it" instead of hiding it.

The rejected alternative, a broad guard, is recorded in D23.

---

## 7. CLAUDE.md and repository rules

The changes below are made. As built they landed together, in one change after the code of phases 1-6, rather than with each phase as section 9 planned. The documents they name are now the reference for their own wording, and they also carry later corrections, such as the sentences 5.5 and 5.7 changed while building.

### 7.1 AGENTS.md

Replace lines 18-19 with:

> - All model traffic goes through the configured Instafy proxy. Do not call model providers
>   directly from the browser or runtime agent. The one exception is a local-engine turn
>   ([docs/Local-Engine-Turns.md](docs/Local-Engine-Turns.md)): for one turn that a person starts
>   from their own message and chooses Claude Code for, runtime-agent on that person's own
>   computer starts their own signed-in, unmodified `claude`, and only that program's own
>   traffic leaves, under the sign-in the person made in it, for Anthropic or for the cloud
>   provider or gateway that sign-in uses. Instafy never reads, stores, refreshes, forwards or
>   proxies that sign-in, sets no `ANTHROPIC_*` or `CLAUDE_*` variable for it but the person's
>   own `CLAUDE_CONFIG_DIR`, gives it no Instafy token or project secret, sends it nothing but the
>   person's own message, and sends no other model traffic around the proxy. Claude Code's own
>   permission settings, not runtime-agent's folder containment, bound what its tools do. Do not
>   widen this exception.

Add under Security invariants, after lines 29-30:

> - Never accept, store, refresh, forward or deliver a Claude sign-in. The controller refuses
>   Claude sign-in material in credentials and project secrets (`claude_material.rs`): `sk-ant-`
>   values other than Claude API and Admin API keys, `claudeAiOauth` bodies and the secret name
>   `CLAUDE_CODE_OAUTH_TOKEN`; do not add a path around that refusal. A local-engine turn
>   starts only from its person's own message to their own computer, runs once in the
>   foreground, and never from an automation, plan, resend, queue, goal wake-up or hand-back:
>   keep every dispatch path behind `claude_code_lane::check_sender` and `claude_code_lane::admit`.

### 7.2 docs/Architecture.md

Line 9 becomes:

> - **AI proxy**: all model traffic must flow through the proxy (`PROXY_BASE_URL`), except a local-engine turn's own traffic, which goes from the person's own signed-in `claude` on their own computer to Anthropic, or to the cloud provider or gateway that sign-in uses ([Local-engine turns](Local-Engine-Turns.md)).

Line 470, the first paragraph of "AI Proxy" (its heading is line 469), becomes:

> All automation must route through the proxy. Do not call OpenAI/Anthropic directly. A local-engine turn is the one exception, and it is not automation: for one turn its person starts, runtime-agent on their own computer starts their own signed-in `claude`, which talks, under their own sign-in, to Anthropic or to the cloud provider or gateway that sign-in uses. Nothing Instafy runs for that turn calls a model, and the turn holds no proxy token ([Local-engine turns](Local-Engine-Turns.md)).

In "Agent Job Trigger", the bullet's first sentence (lines 231-233, ending "it keeps no such key.") becomes:

> Where device grants or local-engine turns are on for its sender, a user message also keeps its kind as `metadata.trigger`, over any value a client wrote; anywhere else, and for a send with no kind, it keeps no such key.

The same section adds that the lane is on for the users `CLAUDE_CODE_LANE_USER_IDS` lists, which is parsed like `DEVICE_GRANTS_USER_IDS`.

A new section, "Local-Engine Turns", goes after Device Grants (which ends at 322):

> A local-engine turn is one @octo turn whose sender chose, in Instafy Desktop, to have their own signed-in `claude` on their own computer carry it out ([Local-engine turns](Local-Engine-Turns.md)). It exists only for the users `CLAUDE_CODE_LANE_USER_IDS` lists.
> - Dispatch admits it only from its person's own session, for a plain message to their own @octo, on their own ready private runtime that carries the attested `claudeCode` capability (in v1 only Desktop on macOS asks for it; the controller cannot verify which client did), with no other lane turn of theirs running or waiting, and stamps the job `engine = 'claude-code'`. Nothing Instafy sends by itself, queues, resends or delegates is admitted.
> - The job holds no credential, device grant or plan role, is leased once and only within a minute of the send, by that runtime alone, and gets no proxy token, model-facing controller token, project secret or history. It costs no credits. Nobody can steer it; any member with write access may stop it.
> - Apply the migrations that add `agent_jobs.engine` before deploying the controller that reads them. Keep `CLAUDE_CODE_LANE_USER_IDS` empty until the previous controller pool is retired: an older controller would unpin and requeue such a job. To roll back, empty it first, then wait until no job with `engine = 'claude-code'` is queued or leased: queued ones start or fail within about 70 s, and a running turn keeps its lease until it ends, at most 3000 s after its one-minute start window. Stopping the runtime that runs one fails it at once. Then roll back.

### 7.3 README.md

Add after line 154:

> - Exception: local-engine turns in Instafy Desktop on macOS. A person can choose, for one message, to have their own Claude Code, signed in on their own computer, carry it out. It runs on their own Claude Code sign-in, under Anthropic's current terms, and that sign-in may bill their Claude plan or their own API or cloud account; its traffic goes from Claude Code to Anthropic, or to the cloud provider or gateway that sign-in uses, never through the Instafy proxy, and Instafy never reads, stores or forwards that sign-in ([Local-engine turns](docs/Local-Engine-Turns.md)). It is off unless `CLAUDE_CODE_LANE_USER_IDS` names the user. Anthropic's terms say that, unless Anthropic has agreed otherwise, running Claude Code in a product or service requires accepting Anthropic's Commercial Terms of Service, keeping Claude Code unmodified, with no sign-in method removed, disabled or restricted, and not paying for, reselling or intermediating Claude usage: each person signs in with their own credentials. Instafy meets that condition before it puts any user id in `CLAUDE_CODE_LANE_USER_IDS`, its own staff's included. An operator who puts any user id in it, their own included, takes on the same condition.

### 7.4 Other documents

- **docs/Self-Hosted-Runtime-Security.md:52-63.** Add: "A local-engine job is not a platform AI job, though it holds no credential: only its sender's own private runtime with the attested `claudeCode` capability leases it, once and within a minute of the send, and it gets no proxy token, model-facing controller token or project secrets ([Local-engine turns](Local-Engine-Turns.md))."
- **docs/Chat-Activity.md.** The lane failure sentences, under the rule at 91-101.
- **docs/Credits-Billing.md.** A lane turn costs no credits, and the usage it shows is Claude Code's own report.
- **docs/Settings-UI.md.** The "Claude Code on this computer" status row in Your AI.
- **docs/Runtime-Machines.md.** Lane saves leave out `.claude/`, `CLAUDE.local.md`, the `.mcp.json` at the folder's root and any file that holds an `sk-ant-` token (3.8).
- **claude-plugin/instafy/README.md:6-8.** Keep the text, and add: "Separately, Instafy Desktop can run your own Claude Code for one message you choose in an Instafy chat ([local-engine turns](../../docs/Local-Engine-Turns.md)). If you installed the plugin, its skill is available in such a turn, as in your own sessions, but its tools are not, and they still cannot start a turn." Phase 0 checked neither half for a plugin the person installed: no such plugin loaded in any of its runs, only Claude Code's four built-in ones, and that the plugin's tools stay out rests on item 3's unchecked part (B.4). What Phase 0 did show is that every signed-in run, all under `--setting-sources user`, listed skills and an agent that the signed-out run, with an empty configuration folder, did not. That they come with the sign-in is an inference, and no run compared them with the person's own sessions (3.3, B.2).
- **docs/CLI.md:1139-1141.** Unchanged. "None starts an agent run" stays true of `instafy mcp`.
- **docs/Local-Engine-Turns.md.** This document. Every link in this section, and the 2.1 migration comment, points to it, and docs/README.md lists it. Its short opening section, "For people and operators", written for phase 8, covers:
  - the choice in Desktop (macOS only in v1);
  - `CLAUDE_CODE_LANE_USER_IDS`, and the condition from Anthropic's terms that comes before any user id goes into it (7.3);
  - the proxy-rule exception and the credential guard;
  - what a lane job holds and does not hold;
  - what the lane cannot prevent (1.2);
  - the failure codes.
- **No changeset.** Neither `@instafy/cli` nor `@instafy/provider-contract` changes, unless D9's alternative is chosen.

### 7.5 The seeded CLAUDE.md

The file is packages/runtime-agent/assets/instafy/CLAUDE.md, from ca048eab2. Lines 15-21 say the session is not an Instafy job, which is false for a lane turn.

A lane turn does not load the file. Claude Code's documentation says that project CLAUDE.md files, in the working directory and its parents, their imports and `.claude/rules/` load only through the `project` setting source, and CLAUDE.local.md only through `local`. Under `--setting-sources user` (3.3), a lane turn reads only the person's own `~/.claude/CLAUDE.md` and user rules. So no Instafy-written text reaches a lane turn through this file or the `AGENTS.md` and `INSTAFY.md` it imports (lines 1-2), and the lane does not depend on the file at all. Claude Code can still open it as an ordinary file, so lines 15-21 change to read true in both cases; the person's own sessions are the ones that load it.

Instafy writes nothing for a single turn: no per-turn note file, and no import of one. Such a note would be an Instafy-written instruction delivered with each turn, which is too close to the system prompt this lane must not add.

Lines 15-18 become:

> - **`instafy preview open … --start`.** `AGENTS.md` starts servers with it. In a Claude Code session, including one Instafy started from its chat, it opens a private Instafy preview as the signed-in person, with a tunnel and a card in Studio, and needs a conversation. Start a server in the background with your own shell instead, and do not open an Instafy preview unless the person asks for one.

Lines 19-21 become:

> - **`instafy web search`.** It answers only in turns Instafy's own agent runs, never in a Claude Code session, including one Instafy started from its chat. Find links with your own search, then read the pages with `instafy web read <address>`, as `AGENTS.md` says.

How existing spaces receive the change:
- **Desktop folders.** The runtime scaffold changes CLAUDE.md from write-if-missing (RA/jobs/learn.rs:862) to `upgrade_bundled_skill`, as AGENTS.md already uses (853-860). A new `LEGACY_CLAUDE_DOC_SHA256` holds only the SHA-256 of this branch's current text. It leaves out origin/main's one-line `@AGENTS.md`: a repository can keep exactly that as its own CLAUDE.md, and `upgrade_bundled_skill` matches bytes only (RA/jobs/learn.rs:1127-1146), so it cannot tell Instafy's old seed from a team's file. A Desktop folder that still holds the one-line file keeps it and misses the new notes, which the lane does not depend on.
- **Canonical spaces.** They upgrade through the hash-guarded bootstrap (`plan_project_memory_writes`, RC/projects.rs:6177; template list at 1003-1018), which replaces a file only while it still matches the hash the bootstrap recorded for it (6244-6245). That record does not prove Instafy wrote the file: the bootstrap also records a file that already equals the template (6258-6265), and Studio asks for a bootstrap on every page load (FE/screens/useProjectMemoryBootstrap.ts). A space whose own CLAUDE.md was the one-line `@AGENTS.md` while that was the template is therefore recorded like Instafy's seed, and moving the template off that text would rewrite the team's file on `main`, and through the pre-turn refresh in the space's Desktop folders. So the bootstrap never replaces a CLAUDE.md whose recorded hash is the one-line file's: such a space keeps it, as a Desktop folder does, and an Instafy-seeded space that still holds it misses the new notes. This holds from the first release whose template is not the one-line file, which is ca048eab2's if that commit lands first.
- **New spaces** get the file through git-service's seed (packages/git-service/src/repo.rs:25-28, 410).
- **Pinned phrases** are updated in the same change: RA/jobs/learn.rs:2167-2230 and RC/projects.rs:6637-6690. packages/git-service/src/repo.rs:736 compares the seeded file with `CLAUDE_DOC_TEMPLATE` itself, so it follows the template and needs no change.

Phase 0 item 2 checks that a lane turn loads neither this file nor its imports. It also checks that `AGENTS.md` does not load on its own: Claude Code reads it as project instructions (3.9), and its documentation does not say which setting source governs that. On 2.1.325 both held, with caveats (B.2). A reading of that version's code, not a run, found that `AGENTS.md` loads only through a built-in plugin (`cc-plugin-agents-md`, listed in every `init`, the signed-out run's included), whose lookups the project setting source gates. The floor version, the `claude-md-and-agents-md` variant, positive controls and the files loaded on demand below the root are still open (B.4). If the project CLAUDE.md, its imports or `AGENTS.md` load in a lane turn, stop and revisit before Phase 8. This file is guidance, not a control, and teammates can edit it.

---

## 8. Tests

No suite needs a Claude login, and public CI holds no Anthropic secret (AGENTS.md:33-34).

**The fake binary.** A script at packages/runtime-agent/tests/fixtures/fake-claude (new). It records its argv, stdin, environment and cwd to a file the test reads. It provides:
- `--version` and `--help` variants:
  - an old version;
  - missing flags;
  - help text saying bare is the default, with and without `--no-bare`;
  - help text saying bare "will become the default".
- `auth status` output: signed out, and signed in with each `authMethod`.
- `auth status` variants: signed in through claude.ai, signed in with an API key, and signed out.
- `-p` scenarios from canned stream-json:
  - success with tool calls and edits;
  - a sign-in failure, and a plan limit;
  - a resume miss that exits before `init`;
  - permission denials;
  - a hang, and a stall;
  - a `result` while only a background command or Monitor watch (`local_bash`), or an `ambient` task, is live, followed by more output;
  - a `result` while a background subagent is live, followed by a later `result`;
  - the orders Phase 0 saw on 2.1.325 (B.2, item 5): a subagent's follow-up turn, with a second `init`, that runs before the main turn's `result`, both results then printed back to back (`background-agent`); and a background command's follow-up after the main turn's `result` (`bash-wait`);
  - orders no Phase 0 run showed, which the rule also handles (3.6), built by hand from the shapes those runs printed and, where no run printed one, from a reading of 2.1.325's code. Phase 0 saw none of these orders: a background command's follow-up before the main turn's `result`; a peer message's turn between a subagent's notification and its follow-up; a subagent's follow-up that starts after the main turn's `result`, within the follow-up grace, and one that never starts while a background command keeps `claude` alive; a subagent's notification during a tool step that goes on to the next model request, which may fold it into the running turn, once while a background command keeps `claude` alive and once with nothing left to run, after which `claude` exits 0 by itself; a subagent's notification before a tool step that a hook ends, so that it starts a follow-up turn after the main turn's `result`; a worktree subagent's notification printed before the main conversation's next tool result and model request, whose follow-up turn comes only after a background command's; a task that a subagent in the foreground started in the background and that outlives it; a background subagent that ends while a task it started still runs, so that the task's follow-up turn and then the subagent's come after the main turn's `result`; a Monitor watch's event turn, whose `origin` names no run; a Monitor watch whose event turns keep coming while a subagent's follow-up never does, once with turns that only report and once with turns that each start a helper of their own; a helper that an event turn starts while the person's subagent runs, with the `result`s held back until the subagent's follow-up; a background command's follow-up that ends in an error while the turn waits for a follow-up that never comes, after which `claude` exits 1 by itself; the same wait ended by an exit 1 after a `result` that was no error (`result-crash-during-wait`) and by an exit 143 that no SIGTERM of the runtime's caused (`result-killed-during-wait`); and a subagent and a background command that end together, the subagent's notification run as a held turn and answered once by the command's follow-up (`result-held-notification-then-command`) and once by the turn owed to it, which has no `origin` (`result-held-notification-then-owed-call`); a resumed session's notices about an earlier turn's background tasks, run as held turns that name no run before the person's own turn (`result-resume-notices-before-the-persons-turn`); a crash during the wait that first writes its own error `result` with no `origin` (`result-crash-result-during-wait`); a subagent's notification that only repeats a usage limit already reached, after a refused request, run as a held turn that nothing answers (`result-usage-limit-repeat`); and a subagent's notification held for a build's follow-up after five Monitor event turns used up the wait's restarts (`result-held-after-five-event-turns`);
  - a `setsid` grandchild, and a double-forked daemon;
  - exit 143 on SIGTERM;
  - malformed lines;
  - an `init` event that reports a different cwd, a different mode or an MCP server, one that lacks a documented field, and one whose `session_id` is not a UUID; a follow-up's `init` after a `cd` inside the folder; a later `init` that started in another folder; and a later `init` whose `cwd` is outside the folder while its `original_cwd` names the folder.

**The live suite.** It is gated by `INSTAFY_CLAUDE_CODE_LIVE=1` and runs only on a developer machine with a signed-in `claude`. A person runs it by hand, on their own computer and Claude account, as for Phase 0 (9); no CI job or automated agent sets the variable.
- When the variable is unset, it reports "not run" and never passes.
- When the variable is set but no ready `claude` is found, it fails.
- It runs the Phase 0 checklist on the installed version and prints that version. A maintainer then raises `CLAUDE_CODE_LANE_VERIFIED_THROUGH`, a constant in runtime-contracts, in a reviewed change. runtime-agent compares the probed version with it and attests `verified` beside `cli` (2.10), and Studio reads that flag instead of keeping a copy of its own.

**runtime-controller** (`cargo test -p runtime-controller`, database-backed like RC/tests_device_grants.rs and RC/self_hosted_platform_lane_tests.rs):
- **Intake.**
  - The claim is stripped for every caller, the service role included. An unknown value is a 400.
  - The claim never persists on a message, payload or queue entry.
  - A client `claudeCode` stamp is stripped at dispatch. On `/messages/record` it, the `turnEngine` claim and `claudeCodeFailure` are stripped, for the service role too. A member's recorded message also loses the kind `claude_code_machine_stopped`; the service role's keeps it, without the stamp and with no run.
- **Gate: one negative test per condition in G1-G8.** The cases are: the service role; a job token; an automation; a goal wake-up; a hand-back; a site ask; a queue drain and Send now; `retryOfMessageId`; `goalContinuation`; `dispatchContent`; `displayContent`, `display_content`, `composerMessage` and `composer_message`; two targets; a teammate's runtime; a hosted, service-owned, Personal Browser, not-ready or busy runtime; a missing or unattested capability; attachments; `/` text; a terminal intent; a sender who is not allow-listed; a second active turn; a new conversation, including a claimed `POST /dispatch-prompt` that names a new conversation id, which Stage 2 refuses and whose conversation insert rolls back; a send with no `input`, and one with `input.kind: "device"`; an automatic-retry claim; `allow_internal_review`, `allow_silent_automation_decline` and `goal_parent_job_id`; `controllerDispatch`, `spaceReview` and each special-dispatch key; a request or conversation `thread_kind`; browser-transport and runtime-spread metadata, which turn `plain_turn` off (RC/dispatch.rs:1796-1801); one target that is not @octo; `workerInputRouting`; a message recorded earlier under the same client message id; an execution mode other than `apply`; `plan_seed`, `tool_limits`, `repo` and `requested_preview`; `writeIntent: false` and a read-only write scope; text over the prompt limit; a send with no `runtime_id`; a runtime row in another project, and a missing one; a chat whose device grants name someone else (409 `claude_code_conversation_granted`). Each refusal writes no prompt, run, message or job, and burns nothing.
- **Gate: one admitted turn.** It stamps the metadata, writes `engine`, clears the credential of a BYOC sender, sets no conversation runtime preference and creates no `ai_usage_jobs` row. Its payload's `prompt_text` is the recorded message text, with no preamble or segment; its metadata holds only the keys 2.5 allows, so a client `userId` is dropped; and the payload has no `bootstrap`.
- **Gate: group chats.** A claimed send in a group chat is never turned into an evaluation and gets no preamble (2.2).
- **JobTrigger.** Lane users get a kind. Resends and goal continuations get none. Grants stay off for users who are only on the lane list.
- **Lease.**
  - Only the pinned, owned, attested and ready runtime leases the job.
  - It is never leased by a hosted runtime that reports the capability, the person's other runtime or a Personal Browser runtime; never after 60 s; never twice; and never as a batch's second job.
  - The leased job has no envelope, metering bind, controller token or history, and does have a workspace token.
  - The lane job is leased first, and alone, even when a team plan's job and an ordinary job for the same computer have smaller priority numbers and older times; each of those follows (2.4, rule 7).
- **Moving and re-running.**
  - A runtime stop fails the job as `claude_code_machine_stopped` and requeues nothing. Its failure message, and the ones the sweeps write as `start_by_passed` and `run_once_interrupted`, carry the controller's stamps and `claudeCodeFailure` (5.5).
  - A stop through the real stop route publishes the failure message and `run.completed` with its failure code, each only after the job and the run are failed in the database.
  - A stop never waits on its turn's chat: with the chat held `for update` by another transaction, the stop commits, and the run's failure, one Home row and one failure message follow once the chat is free. A second write records nothing, and the sweep step writes the end of a stopped turn whose own write never committed (2.9).
  - A message a write member or the service role records with a stopped turn's `jobId` and kind never stands in for its end. Through the real stop route, and through the sweep step when the stop's own write was skipped, the run still fails, and one failure message with no author and the stamp is written on the run and published, with `run.completed`, once. A row that misses any one of the three marks (no author, the turn's run, the stamp) does not count either, and a write after the real end records nothing.
  - An expired lease, in a space that is still active, means the job is never leased again and ends as `run_once_interrupted`, and a heartbeat on it gets a 409.
  - Both stranded-platform queries, limit waits, the rate-limit requeue and upstream pacing ignore lane jobs.
- **Refusals.**
  - Steer is refused with a 409, for the author too. Stop still works for members.
  - These all refuse: `/agent/secrets`, `authorize_active_job`, proxy-token renewal, a plan from a lane parent, queue enqueue and restore, and automation create and update carrying the claim.
  - The busy-to-queue fallback refuses a claim.
  - A claim in a chat that device grants name for someone else gets 409 `claude_code_conversation_granted`, and nothing is recorded.
- **Completion.**
  - Only the computer that leased a lane turn ends it or posts to it: a token a write member mints with no runtime gets 401, and a teammate's computer and the person's other computer each get 404, while the job is queued and while it is leased, and nothing is written (2.6).
  - The steps the runtime sends as notes keep `details.presentation` exactly as sent, for the author and for a teammate (3.7).
  - The provider is forced to `claude-code`.
  - A forged `codex/run-log` bills nothing, and the usage row is `billed: false`.
  - The failure code is validated and copied.
  - Lane state is saved only when well-formed, and a Codex job's `claude-code` state is dropped.
  - The lane loader resumes only for the same person, runtime, conversation and agent, skips a job that saved no state, such as a stopped turn, and honours reset. The Codex loader never returns lane state.
- **Schema.**
  - The CHECK rejects a lane row with a credential, grants, a parent, a plan group or a role.
  - The unique index fails the second of two concurrent admissions with 23505, mapped to 409.
  - G8 and the index agree for a queued job whose window has passed.
- **Capability.**
  - The token scope is issued only with `localEngine`, with the switch on, and to a person's own session: never to the service role, even when it names an allowed subject.
  - Attestation drops `claudeCode` for hosted, service-owned and unscoped runtimes, and rebuilds only the known fields.
  - Status shows it only to the owner, and only with the switch on. `claudeCodeLane` is present only for a viewer the switch covers.
- **Guard.** Every row of section 6, including a Claude body stored as `codex_auth_json`. A recorded refresh-URL override shows that no outbound refresh happens. Also covered: decoding a legacy row; secret create, update and delivery; the device-login provider list. The proposed narrow rule (D23) is tested both ways. A Claude API key (`sk-ant-api…`) or Admin API key (`sk-ant-admin…`), for example under `ANTHROPIC_API_KEY`, is still stored and delivered to Codex jobs, as today. Any other `sk-ant-` value in any letter case, a `claudeAiOauth` body, also as a project secret's value, and the name `CLAUDE_CODE_OAUTH_TOKEN`, also written `claude-code-oauth-token`, are refused. A value with a letter or digit right before `sk-ant-`, such as `risk-ant-…`, is not. The GitHub import passes over a `GITHUB_TOKEN` that holds Claude material for `GH_TOKEN`, and with only such a row imports with no token.
- **Payload.** A lane job's payload, built the way dispatch builds it, equals runtime-contracts' recorded `laneJobPayload` once its ids are placeholders, and a client's `workspaceMode` never changes its top-level `executionMode` (2.5).
- **Project memory.** The bootstrap never replaces a CLAUDE.md whose recorded hash is the one-line `@AGENTS.md` file's (7.5).
- **Migrations.** `node scripts/check-supabase-migrations.mjs` and `pnpm test:migrations:empty-db`.

**runtime-agent** (`cargo test -p runtime-agent`, hermetic, with the fake binary):
- **Capture.** A relative path, a file or directory that anyone but its owner and the `admin` group can write, a foreign owner, or a path under the workspace root or the project folder gives no capability. A target in a directory that only the `admin` group can also write, as Homebrew's `/opt/homebrew/bin` is, passes. The variables are scrubbed after capture.
- **Probe.**
  - Each `reason` is produced.
  - `planSignIn` is true only when `auth status` reports `claude.ai` or `oauth_token`, and false when it reports another method or exits 1.
  - A flag missing from `--help` is logged and does not fail the probe.
  - "Will become the default" wording is not `bare_default`.
  - `--no-bare` is passed only when listed.
  - A per-turn probe that disagrees with the capability registers again, and while the capability says not ready, a timed probe registers again once the result changes.
  - A value published before a renewal task starts registers again at once, for a fresh registration and an adopted renewal alike, and an unchanged value does not (3.2).
  - The startup probe's three commands share one deadline: a hung `auth status` gives `probe_failed` (3.2).
  - Where the lane is offered, a malformed grant makes a lane job fail with its own reason, and no grant with `binary_missing`; elsewhere, and on a Personal Browser runtime, it is always `binary_missing` (3.1).
  - A changed binary is probed again.
  - `verified` is true only for a version at most `CLAUDE_CODE_LANE_VERIFIED_THROUGH`.
- **Command.** The argv is exactly as in 3.3, with none of the forbidden flags and nothing in argv but flags. stdin is byte-for-byte equal to `prompt_text`.
- **Environment.**
  - The child gets exactly the allowlist, the D26 values Desktop granted, and `ENABLE_CLAUDEAI_MCP_SERVERS=false`. `CLAUDE_CONFIG_DIR` is the one `CLAUDE_*` name it can get, and only with the granted value.
  - A granted `CLAUDE_CONFIG_DIR` or CA file that fails the checks in 3.2 gives a not-ready capability (`binary_unsafe`). Any other name in `INSTAFY_CLAUDE_CODE_ENV_JSON` is left out.
  - This holds even when the process environment holds `ANTHROPIC_*`, `CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CONFIG_DIR`, `HTTPS_PROXY`, `OPENAI_*`, `CODEX_*`, `CONTROLLER_ACCESS_TOKEN`, a project secret and a poisoned `HOME`.
  - PATH entries under the workspace are dropped.
- **Branch.** Tested with a mock controller, as in RA/jobs/granted_turn_tests.rs:
  - A lane job makes no `/agent/secrets` call, and gets no input task, proxy auth, `ProxyEnvGuard`, CodexClient or preflight.
  - `run_apply_job_observed` refuses a lane job.
  - A lane job that arrives in a batch fails.
- **Codex exec policy.** The embedded Codex's exec policy refuses a command that starts `claude` (D22), in each form D22 says it refuses, for every loader.
  - The lib tests look only at the harness rule's own matches, by its justification, so a host's own Codex policy (`/etc/codex` rules, `requirements.toml`, managed preferences) cannot change their result.
  - The end-to-end proxy test fails closed: its commands run without a login shell, so the test's PATH, with the stand-in first, is kept, and it asks for `claude` only after `command -v claude` printed exactly the stand-in's path. A rule that went missing therefore never starts a real `claude` on the maintainer's Mac.
  - The command hook (D-M): its lib tests read each direct form D22 lists, the other forms it refuses, shells that would read the session's input, scripts it cannot read, and commands that only name `claude`, which must run. The same end-to-end proxy test asks, in one real turn, for each direct form, a wrapper and a bare shell. Codex runs the hook from the harness's requirements, as runtime-agent's own executable, before every command and refuses each, while the same forms of another program run. Every form there names only the stand-in, never `~/.local/bin/claude`, so a hook that went missing starts nothing real either.
- **Refusals.** Every check in 3.9, including project configuration, a root `.claude/` or `.mcp.json` that git does not track, a recursive import through `AGENTS.md`, an import in a root `CLAUDE.local.md` that git does not track, a tracked symlink that points outside, a folder with both `.git` and `.instafy/.git` (the pre-flight reads `.instafy/.git`), and a git command that fails. Also: a folder with no repository (D-A); untracked root `AGENTS.md` and `INSTAFY.md`, which pass, and a link or a nested file under those names, which do not (D-B); the memory files Instafy seeds, current and every earlier version, which pass, tracked or not, beside an untracked `.env`; a memory file that links to an untracked file or out of the folder; nested imports through a linked folder; and names a Mac opens as Claude Code's (`.mcp.jſon`, `AGENTſ.md`).
  - **The reading (D-L).** Beside an untracked `.env`, every way of writing an import that the reviews found Claude Code reads is refused end to end: in a list item's code span, after an HTML tag or a comment, on a fence line that ends the file, before an escaped character (`**Note**@.env\#`), cut at `#`, in a link's text with escaped brackets (`[@x\]/../.env](u)`) and with comments removed (`<!-- a -->@.e<!-- b -->nv`). So is one in another code span or a code block, which Claude Code skips. The refusal names each word's longest path that may not load.
  - **Paths outside the folder.** Beside an untracked `.env`, path aliases (`@/components/ui/button`), version ranges (`zod@~3.22.4`) and `@..` pass, in code or not, while `@/etc/hosts`, `@/../etc/hosts`, `@/components/../etc/hosts`, `@~/notes.md` and `@../README.md` are still refused. The root is asked for a name as written and in NFC.
  - **Cost and bounds.** A memory file of lines of `@` or `[@`, up to 1 MiB, and one with a word of more than 4,096 characters are refused at once as `preflight_failed`, also end to end, while a word of exactly 4,096 characters, and a short file of minified lines, are read. A memory file reached by several paths is read once; memory files with more than 20,000 candidates are refused; the seeded root files are found once per pre-flight, so a root of 6,000 entries and a memory file of 1,000 untracked imports are refused in moments; and a pre-flight past its deadline is refused, while work it abandoned stops at its next file.
  - A tracked link never makes the untracked file it points at tracked. The test gives the link a name that reads as the file's, as a teammate's `Credentials.json` link to `credentials.json` does on a case-sensitive folder; a Mac's usual folders cannot hold both names.
- **The turn's own refusals.** A pre-turn refresh that refuses saves, and a Stop before the spawn, start no `claude`, and an unreadable final status saves nothing and says so (3.1, 3.8). A Stop while the pre-flight's git command waits ends the turn at once, with no completion, no report and no probe, and the next turn on the computer runs (3.9).
- **Supervision.**
  - Stop: SIGTERM, then the kill path. A sleeping child and a `setsid` grandchild are gone. There is no completion, and the stopped report leaves out `.claude/`.
  - End of turn: a top-level `result` with nothing live but a background command, a Monitor watch or an `ambient` task, and with every top-level `init` answered, ends the turn with SIGTERM and the kill path. Output after it is ignored, and the exit 143 that follows counts as exit 0. While a background subagent is live, a `result` does not end the turn.
  - The orders Phase 0 saw on 2.1.325 (B.2, item 5): a subagent's follow-up turn that ran before the main turn's `result` holds the turn until the follow-up's `result`, which gives the reply (`background-agent`); a turn whose first `result` comes while only a background command runs ends there, and the command's follow-up never gives the reply (`bash-wait`).
  - Orders no Phase 0 run showed, which the rule also handles (3.6): a subagent that ended before the main turn's `result` but whose follow-up starts after it, within the grace, holds the turn until the follow-up's `result`, which gives the reply; one whose follow-up never starts, while a background command keeps `claude` alive, ends the turn after the grace, at the results read and as a success, the command stopped with it, and the run log says so, with no restart used; so does a notification that the running turn may have folded in during a tool step, which stays awaited though no follow-up turn comes; the same order with nothing left to run ends when `claude` exits 0 by itself, with the person's reply, a run-log line that says `claude` exited and well inside the grace; the same order where a background command's follow-up ends in an error and `claude` then exits 1 by itself succeeds with the person's reply, its exit status read as the follow-up wait reads it; the same wait ended by `claude`'s exit 1 after a `result` that was no error, as a crash whose own `result` was never written exits, or by its exit 143 on a SIGTERM the runtime did not send, fails as `crashed`, with no run-log line (`a_crash_during_the_follow_up_wait_fails_the_turn_as_crashed`, `an_outside_sigterm_during_the_follow_up_wait_fails_the_turn`); Monitor event turns that keep coming restart the grace five times, after which the turn ends at once as it waits only for the follow-up again, with the person's reply, the watch stopped and the run log's five restarts; so do event turns that each start a helper of their own, which ends and is followed up, two restarts a helper, the latest helper's follow-up giving the reply (`event_turns_that_keep_starting_helpers_still_end_the_wait`); the follow-up of a helper that an event turn started while the person's subagent ran comes last, ends the turn and gives the reply, with the `result`s held back until the subagent's follow-up (`the_latest_follow_up_gives_the_reply_whichever_turn_started_its_task`); a subagent's notification run as a held turn is awaited past the held `result`, which never gives the reply, until the next turn answers it, ends the turn and gives the reply, whether that turn is a background command's follow-up or the turn with no `origin` owed to it (`a_command_follow_up_that_answers_a_held_notification_gives_the_reply`, `a_held_notification_is_awaited_until_the_turn_owed_to_it`); a resumed session's notices before the person's own turn do not end it, and the person's `result` gives the reply (`a_resumed_sessions_notices_before_the_persons_turn_do_not_end_it`); a crash that writes its own error `result` during the wait fails the turn by it, with the crash's words, the run-log line saying `claude` exited (`a_crash_result_during_the_follow_up_wait_fails_the_turn_by_it`); a usage-limit repeat that nothing answers fails the turn as `plan_limit` with its reset time, though `claude` exits 0 (`a_usage_limit_repeat_that_nothing_answers_fails_the_turn_as_plan_limit`); a subagent's notification held after the wait's last restart is still answered by the build's follow-up, which gives the reply (`a_held_turn_after_the_last_restart_still_reaches_its_answer`); a worktree subagent's follow-up that comes only after a background command's follow-up is waited for and gives the reply; after a tool step that a hook ends, the subagent's follow-up is waited for and gives the reply; a task that a subagent in the foreground started in the background is waited for until its own follow-up, which gives the reply; a background subagent that ended while a task it started still ran is waited for until its own follow-up, after the task's, though a tool step and a model request came between its end and the turn's `result`; a task that says it runs in the foreground is not waited for; a background command's follow-up before the main turn's `result` holds the turn to its own `result` but never gives the reply, and neither does a turn whose `origin` is a peer message or a kind the adapter does not know, nor, once the turn's task events name run ids, a Monitor watch's event turn; an `init` with no `result` keeps the turn open; a follow-up's `init` after a `cd` inside the folder passes the launch checks, and a later `init` that started in another folder, or whose `cwd` is outside the folder though its `original_cwd` names it, ends the turn as `unexpected_configuration`.
  - The follow-up wait, in the adapter's and the supervisor's own tests (3.6): a task that ended without a follow-up turn stays awaited whatever tool results and model requests follow its notification; a task a subagent started whose follow-up never comes is waited for only the grace; the wait's grace starts once the turn waits only for follow-up turns and ends it when it runs out, as a success with the run-log line, and never starts while a subagent runs; another turn in between restarts it at most five times, the time that turn takes counting toward no grace, and the turn then ends at once the next time it waits only for follow-up turns; a wait keeps the tasks awaited when its first grace starts, and only one of them no longer awaiting its follow-up turn is progress, which starts a fresh wait with no restart used, while a Monitor watch's event turn, a background command's start, end or follow-up, a peer message's turn, a task in the foreground and the follow-up of a run the turn never started are not, nor is a helper that a turn in between starts, ends and has followed up, though the latest such follow-up gives the reply; `claude`'s own exit during the wait with 0, or with 1 after a background command's follow-up that ended in an error, ends the turn there with the restarts used, while 1 after a `result` that was no error, 143, another code or a signal during the wait, and any exit while the turn does not wait only for follow-up turns, leave it to the exit status (`claude_exiting_during_the_wait_ends_the_turn_as_the_wait_would`); a held turn of a task the wait keeps restarts the grace without a restart, even after the last one, and that grace still runs out when nothing answers it, while a held turn of another task uses a restart (`a_held_turn_of_a_kept_task_restarts_the_grace_without_a_restart`); the tasks the wait reads are those that await their follow-up turn; the standard limits hold a 15 s grace.
  - Held turns and the last `result`, in the adapter's own tests (3.6): the turn after a held one follows up the held run and gives the reply, as the held `result` could have, though it is a background command's follow-up, and every `result` counts toward the tally, the usage and the denials; held turns in a row are all answered by the next `result` that is not held, while held turns that named only a background command's run, or no run once run ids are named, leave the reply as it was; a held `result` with nothing else awaited does not end the turn, the turn with no `origin` owed to it does, and should none come the follow-up wait ends the turn with the reply it had; a `result` with text, a model request or an error is not held; the last top-level `result` read says whether it failed, whatever its `origin`, a held one's included, while a subagent's own `result` is not read ; notices before the person's own turn, held turns that name no run, neither end the turn nor start the wait, the person's `result` ends it, and a resume miss's `result` before any `init` still does; and a held turn that nothing answers after a refused request fails the turn as `plan_limit`, while without the refusal, or once a later `result` answered it, it fails nothing (`the_turn_after_a_held_one_answers_its_notification_and_can_give_the_reply`, `held_turns_in_a_row_are_all_answered_by_the_next_turn`, `a_held_turn_with_nothing_else_awaited_does_not_end_the_turn`, `the_last_result_read_says_whether_it_failed`, `notices_before_the_persons_turn_never_end_it`, `a_held_turn_that_nothing_answers_after_a_refusal_fails_as_plan_limit`).
  - The launch check of a later `init` whose `cwd` no longer exists, in the adapter's own tests (3.6): it passes when the longest ancestor that exists is inside the folder and only plain names follow it, and fails with a `..` after that ancestor, an ancestor outside the folder, a link that leads out or a link whose target is gone, or when its `original_cwd` no longer exists.
  - Usage sums over the turn's results, and the denials of every `result` and `system/permission_denied` line count each tool call once.
  - Wall and stall timeouts; a crash of the fake.
  - A reaper failure sets the latch: a process that outlives the kill sets the latch the turn was given and no other, and the turn still ends with its outcome.
  - Task events that leave out or do not name a live subagent never end the turn early (3.6).
  - stderr that never reaches end of file keeps what was read, and stderr whose end is cut inside the home folder's path shows no part of it, in the outcome or in the failure message (3.6).
  - Shutdown reports nothing, and still puts held pages back.
- **Events.**
  - The fixtures produce the expected JobMessages and drafts, including a command step for Monitor, tool steps for `Agent` and `Task`, and a plan step that carries the whole list TaskCreate and TaskUpdate have built, each time either runs.
  - Commentary clears the draft. Subagent events never draft. Thinking is ignored.
  - Labels pass the runtime-contracts fixtures. A Codex turn's own MCP server named `claude-code` keeps the generic tool label (3.7).
  - Every note carries the `reply_note` placement (3.7).
  - `sk-ant-` is redacted in steps, drafts, the reply, the failure text, the run log and the stopped-turn report. The folder prefix is made relative, and the home directory prefix becomes `~`. Claude Code's slug spellings of the folder and of the home directory are replaced too, in lines shaped like those Phase 0 recorded (3.6). The pre-flight's failure text, git's own words about a broken repository included, names the folder only relative to itself.
  - The run log of a `result` and a `rate_limit_event` in 2.1.325's shape keeps no `costUSD`, `costBasis` or `credential_expires_at`, and of `rate_limit_info` only `status` and `resetsAt`; an `init`, a `task_notification`, a `status` line and an `assistant` message that carry a cost or credential key lose it and keep the rest (3.6).
- **Results.**
  - Success saves without `.claude/`, `CLAUDE.local.md`, the root `.mcp.json` and files whose name or content holds an `sk-ant-` token, with names matched as a Mac matches them (`.Claude/`, `claude.local.md`, `.mcp.jſon`); the not-saved step names each one, a token in a name replaced. A deeper `.mcp.json`, and a file that only names the `sk-ant-` prefix, still save. A failure saves nothing. Held pages are respected.
  - A save that fails after a good run delivers the reply with its note, the `origin/apply-error` artifact and an empty `apply/files`, and its error text has its token and the folder path replaced (D-C/D-V).
  - Failure codes are classified.
  - `--resume` is passed only with a matching runtime id. A resume miss fails with the reset state and starts no second process, also in 2.1.325's shape, an error `result` before `init`, whatever the exit status that follows (2.7).
- **Assets.** The capability JSON shape and its absence off macOS (D18), and the seeded CLAUDE.md's pinned phrases (RA/jobs/learn.rs). The scaffold replaces only a CLAUDE.md whose SHA-256 is in `LEGACY_CLAUDE_DOC_SHA256`, and keeps the one-line `@AGENTS.md` file (7.5).

**origin-http-server:** `.credentials.json` is a secret path, and deleting one is still allowed (6).

**runtime-contracts:** the new labels in `chat_activity_fixtures.json`. The lane's lists (the five not-ready reasons, the 16 runtime failure codes and the three stop and sweep codes) equal those of `claude_code_lane_fixtures.json`, which also records one lane job's payload, `laneJobPayload` (2.5, 2.6). The controller, the runtime and Studio each test their own copies against that fixture: the controller's lists and payload builder, runtime-agent's `NotReadyReason` and `FailureCode` and `LaneJob::of` on the recorded payload, and Studio's status parser and sentence tables.

**desktop-runtime-agent** (vitest):
- Declared keys are stripped from both the inherited environment and `options.env` on every start, including one that gets no grant, and set only from the grant.
- The token body carries `localEngine` only when granted.
- A group whose root has already exited is still signalled until it is gone (`stopDesktopRuntimeChildWithEscalation`, DRA/index.ts:571-647), the existing path that covers a runtime-agent crash (3.6).

**desktop-app** (node tests):
- Detection parsing with fake shells and noisy rc output: an alias, a function, missing markers, and the five D26 values.
- Validation refuses: a relative path, a missing file, a file that is not executable, one writable by others apart from the `admin` group, one inside a workspace or project folder, a symlink to a writable target, and a symlink in a directory others can write. A target under `/opt/homebrew/bin`, which only the `admin` group can also write, passes.
- Consent is per controller and per user. A start bound to the visible session gets the grant for that session's user, also in an unpackaged build; a start that asked for fixed credentials gets none. A user switch drops the grant.
- Off macOS, `status` reports `supported: false` and no grant resolves (D18).
- The replace prompt appears when a runtime started with any launch grant, or one a consent change replaces, has active jobs.
- After `enable`, `disable` or `locate`, the running runtime is replaced only when its grant changes, and another Instafy user's change restarts nothing. **Keep working** puts the consent store back and reports the change as not made (4.3).
- The consent dialog acts for the host context's user, never for a user id in the payload (4.1).
- Extension methods return no secrets, and no login-shell value, only the name of one Desktop can't use.
- While the lane is on, every method answers with the record's path, and what Find or Locate turned up shows only as the candidate, including the same program with login-shell values that fix the recorded ones (4.1).
- New login-shell values for the program in use (4.1):
  - A Find whose login shell gave no answer (missing markers, a timeout, the output cap, a shell /etc/shells does not list) never offers them, and Use for my messages keeps the recorded values. A no-answer Locate beside a record that Keep working puts back offers nothing either.
  - After a Locate with an alias shell, a Find that turns up no program offers them, and Use for my messages records that program with the Find's PATH entries and values. Such a Find whose new values fail too, or whose shell gave no answer, shows `not_found` and asks nothing, and a Locate of the program in use drops a no-answer one. One that also turns up a copy in a usual install folder shows that copy, with its problem, instead.
  - While the recorded values pass, Use for my messages re-confirms the record beside a Find with other values, of the same program or of none, and the dialog lists only the program and the values.
- A relative `CLAUDE_CONFIG_DIR`, a config folder others can write and a deleted CA file each give `shell_setting_unusable` with the variable named, and `enable` refuses them without a dialog. Locate without a Find grants the login shell's PATH and D26 values.
- A status read waits for a consent change before it; the Keep-working refusal's text carries no class name; a replacement that fails after the change returns the method's answer; and a replacement uses a session token only of the runtime's bound user.
- A source-reading test pins main.ts's wiring: every runtime start passes its launch grants, a Personal Browser start gets none, the resume replays none, and the replacement resolves grants for the runtime's bound user.
- The static test that nothing reads Claude credentials.

**frontend** (lint, tsc, `test:unit`, build):
- `claudeCode` is parsed strictly.
- The row appears only in Desktop, and neither it nor the Your AI row appears without `claudeCodeLane`. It can be chosen only with a ready runtime, and otherwise shows disabled, with its reason. The token is used once.
- Submit metadata, `runtimeOverride` and `preferRuntime: false`; the blocked cases; the send gate ignores credits; a claimed send gets `groupParticipationPreflight: {status: "bypassed"}` and is never only recorded; no title request, at send or later, takes a lane message (5.2).
- Queue, Steer, auto-retry, Continue and stashes never carry the claim.
- Failure copy per code, checked against a banned-word fixture. A send refusal keeps its code through `ControllerApiError`, shows its 5.5 sentence, removes the unsent message and puts its text back in the composer with the token pending. Try again is hidden on a lane failure.
- The claim rule is one pure helper, tested for every caller: the composer's Send and a restored stash carry the choice; undo, the goal's help, selection replies, voice, Try again, site asks and Continue carry nothing (5.2). Voice, "Use Instafy AI" and inline completion never send or read a draft while the token is pending. A dictation that the choice catches while it is still listening or transcribing is held too, and neither using nor dropping the choice afterwards sends it by itself, also when the choice comes and goes before its words land.
- A lane failure card needs the controller's stamp; a recorded message with only `aiAccessMode` reads as an ordinary failure, without Try again. A teammate's Details keep the steps, not the raw text (5.5).
- Any `aiAccessMode` other than `managed` or `byoc` keeps a turn out of resends, auto-retry, Try again and title seeds, also when the build lacks its engine (5.6).
- The turn's notes, in the shape the controller stores them, show under the reply with Details closed, and never in Details or the flat list (5.7).
- The starting line and the speaker line follow the viewer (5.7). The `claude_code_runtime_not_ready` sentence follows `details.reason` (5.5).
- Studio parses Desktop's status fields and words exactly the problems and settings Desktop's own sources list, and the Your AI row shows a candidate and reads the status again after a refused action (5.3).
- The teammate label comes only from controller metadata.
- "Anthropic's current terms" is present and "included" is absent. The plan line shows only when the status entry's `planSignIn` is true.
- The credential-modal smoke test passes unchanged.

**Package checks:**
- `cargo fmt --check`;
- runtime-controller's `RUSTFLAGS="-D dead_code -D unused_imports" cargo check --locked --all-targets` and runtime-agent's `cargo clippy --locked --all-targets -- -A clippy::all -D dead_code -D unused_imports`, as CI runs them (AGENTS.md);
- the frontend checks listed in AGENTS.md.

**Public CI.** The runtime-agent job in .github/workflows/build.yml, on Linux runners with no secret, runs the library tests and the lane's hermetic targets: `--test claude_code_lane --test claude_code_supervision --test claude_code_live`, whose real-`claude` test stays ignored, and `--test proxy_integration codex_never_starts_claude::`. scripts/check-rust-ci.test.mjs pins those command lines.

**The daily canary (D6).** `.github/workflows/claude-code-lane-canary.yml` runs the live suite every day against the newest Claude Code release:
- on a macOS runner, the lane's platform;
- signed in with Instafy's own API key, through an `apiKeyHelper` in a throwaway configuration folder that the suite grants as `CLAUDE_CONFIG_DIR`. The lane never forwards `ANTHROPIC_API_KEY` itself (3.4).
- The suite runs in CI only with `INSTAFY_CLAUDE_CODE_CANARY=1` set, and fails there if `claude` is signed in with a Claude plan.
- The workflow never runs for a pull request.
- It needs the `ANTHROPIC_CANARY_API_KEY` secret in the `claude-code-canary` environment; without it the job warns and runs nothing.

A failing run means that release no longer keeps out what the lane's flags should. Until a fixed release or a lane change, raise the floor (3.2) past it, which refuses that version and every older one. The controller's own suite, as `pnpm test:controller` runs it, includes the census example's tests (6).

---

## 9. Phases

Each phase ships on its own. Only phase 1's guard, D22's two Codex controls (phase 4's exec-policy rule and the command hook built for phase 8, D-M) and phase 7's CLAUDE.md upgrade change behaviour before the lane is turned on, and no lane turn runs until phase 8.

Phases 1 to 7 are built, and they land dark. Phase 0 is a maintainer's to run by hand, and phase 8 is the turn-on. Phase 0 ran on 2026-11-16 in a way that departs from its first bullet below; appendix B records how, and what it found.

**Phase 0: verification and prerequisites (no product code).**
- A maintainer runs the following themselves, from a written script, on their own Mac (D18) and login, outside CI, using the floor version of Claude Code (3.2), and records the results with the CLI version in an appendix to this document. Phase 0 needs a signed-in `claude`, so no automated agent takes part: no agent runs `claude` or reads `~/.claude`.
  1. That every flag in 3.3's command is accepted, and the `--help` wording for `--bare` (plus any `--no-bare`) that the bare check reads (3.2).
  2. That `--setting-sources user` keeps all of these out of a lane turn, a gate for phase 8:
     - `.claude/settings.json` and `.claude/settings.local.json` (hooks, `env`, `apiKeyHelper`, `enabledPlugins`);
     - skills, agents, commands, output styles, and any hooks in their frontmatter;
     - the project `CLAUDE.md` files (in the folder and its parents), their imports, `.claude/rules/` and `CLAUDE.local.md`, as Claude Code documents (7.5);
     - `AGENTS.md`, also when the person's user settings set **Project instructions** to `claude-md-and-agents-md`, since the documentation does not say which source governs it (7.5).
  3. That `--strict-mcp-config` with an empty `--mcp-config` loads no MCP server: not `.mcp.json`, not the person's servers, not plugin servers, not claude.ai connectors. Also what `ENABLE_CLAUDEAI_MCP_SERVERS=false` changes.
  4. That `-p` with no prompt argument reads the prompt from stdin.
  5. The stream-json shapes:
     - the `init` fields (`session_id`, `cwd`, `model`, `permissionMode`, `mcp_servers`);
     - `stream_event` text deltas, content blocks and `parent_tool_use_id`;
     - the `system/task_started`, `system/task_notification` and `system/background_tasks_changed` events, their `task_type`, and how they mark `ambient` tasks, which the end-of-turn rule reads (3.6);
     - the `result` fields (`result`, `is_error`, `usage`, `permission_denials`, `total_cost_usd`).
  6. SIGTERM gives 143; what SIGINT does; what happens when stdout closes (EPIPE).
  7. `--resume` with a missing session: whether it exits before `init`, and with which code and text.
  8. The signed-out and plan-limit result texts, from a test OS account with no login.
  9. Whether the Bash tool starts commands in their own process group or session.
  10. What a `-p` run writes into the folder, `.claude/` included.
  11. That `acceptEdits` with `--permission-prompts none` declines edits outside the folder.
  12. That external `@~/…` imports in a project `CLAUDE.md` or `AGENTS.md` load nothing in a lane turn, as item 2 expects.
  13. Whether the macOS keychain shows a prompt naming Instafy when Claude Code, started by Desktop's runtime, reads its own sign-in.
  14. Whether a lane turn loads the person's auto memory for the folder, and whether it writes there (1.2).
- As run on 2026-11-16, Phase 0 departed from the first bullet: at the maintainer's explicit request, an agent drove the written script from a Claude Code session's shell against the maintainer's own signed-in Claude Code 2.1.325, not by hand and not on the floor version. Appendix B records how it ran (B.1), each item's verdict (B.2), what it changed in this design (B.3) and what stays open before phase 8 (B.4).
- Tier 1, which adds `instafy mcp`, the Claude Code plugin and the seeded CLAUDE.md (instafy-dev/instafy pull request 1060; commits a4eb2684c, f25ac5083 and ca048eab2 on its branch), lands first, as the owner chose on 2026-11-13. Phase 7 edits the seeded CLAUDE.md's notes (7.5) and the plugin README (7.4) that they add; the lane itself depends on none of them.
- Start the release prerequisite, which phase 8 records: Instafy accepts Anthropic's Commercial Terms or makes another agreement with Anthropic. Recorded on 2026-11-19 (phase 8). Run a brand and wording review. As built, the lane's strings landed before that review, so phase 8 runs it on every lane string.

**Phase 1: credential guard (controller; useful on its own).** Built, with the GitHub import's fallback and the census of section 6.
- D23 is decided: section 6's narrow guard, which refuses only Claude sign-in material.
- New: RC/claude_material.rs.
- Changed: RC/credentials.rs and RC/secrets.rs.
- The device-login provider test in RC/device_auth.rs.
- packages/origin-http-server/src/publish_policy.rs.
- The first two sentences of the AGENTS.md security bullet (7.1), which describe the guard this phase builds (what they refuse follows D23). Its last sentence names `claude_code_lane::admit`, which Phase 3 creates, so it lands in Phase 3.
- The notice for stored Claude sign-ins (section 6).

**Phase 2: schema.** Built. The first three migrations in 2.1. They are inert on their own. The fourth, the repair step's index, landed with the controller in phase 3. docs/Local-Engine-Turns.md, which the first migration's comment names, lands before them, and docs/README.md lists it (7.4).

**Phase 3: controller lane, dark (switch empty).** Built.
- New: RC/claude_code_lane.rs.
- Changed:
  - RC/config.rs, RC/job_trigger.rs, RC/device_grants.rs (the macro);
  - RC/dispatch.rs, which also skips goal binding for a lane send (2.2);
  - RC/agent.rs (lease, tokens, enrichment, completion, stamps) and RC/agent/proxy_token.rs;
  - RC/active_job_auth.rs, RC/secrets.rs;
  - RC/conversations.rs, RC/send_queue.rs, RC/send_intents.rs;
  - RC/multi_agent_plan.rs, RC/automations.rs;
  - RC/turn_rate_limit_retry.rs, RC/upstream_pacing.rs;
  - RC/runtime/stop.rs, RC/runtime/status.rs, RC/runtime/sweeps.rs, RC/runtime/limit_waits.rs, RC/runtime/register.rs and RC/runtime/token.rs.
- Docs: the last sentence of the AGENTS.md security bullet (7.1); the docs/Architecture.md trigger note and its new Local-Engine Turns section; docs/Self-Hosted-Runtime-Security.md.

**Phase 4: runtime lane, dark (no Desktop grant means no capability).** Built.
- New: RA/claude_code/{mod,command,supervise,events}.rs and RA/jobs/claude_code_turn.rs; as built also RA/claude_code/{job,preflight,saves}.rs (3.1), and runtime-contracts' `claude_code_lane` module and its fixture (2.6).
- Moved: RA/process_tree.rs.
- Changed: RA/main.rs, RA/config.rs, RA/controller.rs, RA/agent.rs, RA/agent_executor.rs, RA/isolated_tool_worker.rs, RA/jobs/mod.rs, RA/jobs/stopped_turn.rs, RA/jobs/activity_labels.rs and RA/jobs/reply_draft.rs.
- D22's exec-policy rule, which phase 8 requires, where each Codex run loads its config (RA/codex.rs:2027-2041). Unlike the rest of this phase, it changes Codex turns as soon as it ships.
- A measurement of the process tracking's CPU cost over a long turn (3.6). Done on a debug build: about 74% of one core with 770 processes, mostly system time (D-F). Phase 8 measured a release build at 38% to 53% of one core, and on macOS replaced it with a tracker that reads only the tracked subtree, at 0.3% to 0.6% (D-F).
- The runtime-contracts fixtures and the `CLAUDE_CODE_LANE_VERIFIED_THROUGH` constant (8), the fake binary and its tests, and the live suite gated by `INSTAFY_CLAUDE_CODE_LIVE` (8), which Phase 8 runs.
- The proxy-rule exception text in AGENTS.md, docs/Architecture.md:9 and 470, and README.md. It lands with the first code that starts `claude`.

**Phase 5: Desktop.** Built.
- New: DA/claudeCode/*.
- Changed: DA/desktopExtensionRegistry.ts, DA/publicDesktopFeatureManifest.ts, DA/main.ts, DA/codexCredentialBridge.ts and DRA/index.ts.
- Their tests.

**Phase 6: Studio.** Built. The hosted Studio's manifest, which moved to phase 8 (D-E), lists the module too.
- FE/features/frontendFeatureModule.ts (the `turnEngines` slot), FE/features/claudeCode/* (new), FE/features/publicFrontendFeatureManifest.ts and the hosted Studio's manifest, packages/frontend/hosted/hostedFrontendFeatureManifest.ts (5.1).
- FE/services/runtimeController/runtimes.ts, FE/services/runtimeController/conversations.ts and FE/runtime/useRuntimeMenu.ts.
- SC: ComposerActionMenu.tsx, ChatComposerSurface.tsx, ChatPanel.tsx, composerTurnEngine.ts, useChatSubmitFlow.ts, chatComposerAffordances.ts, CredentialsSettingsCard.tsx, RunFailureNotice.tsx, useRunFailureAutoRetry.ts, useChatRunStopContinuation.ts, useChatCredentialGate.ts, sendIntentErrorMessage.ts, AgentJobThreadPreviewLayout.tsx, AssistantSpeakerIdentityPill.tsx, chatSendQueueStorage.ts and chatMessageStashEnvelope.ts.
- FE/conversations: runFailurePresentation.ts, useConversationSubmitFlow.ts, useConversationAutoTitle.ts, useConversation.tsx and useConversationControllerDispatch.ts.
- Tests.

**Phase 7: CLAUDE.md and documents.** Built. The documents of phases 1, 3 and 4 landed with these (section 7).
- The template, packages/runtime-agent/assets/instafy/CLAUDE.md, and the upgrade rules and pinned tests in RA/jobs/learn.rs and RC/projects.rs (7.5).
- docs/Chat-Activity.md, docs/Credits-Billing.md, docs/Settings-UI.md, docs/Runtime-Machines.md and the plugin README.

**Phase 8: turn it on.**
- Do this only after the previous controller pool is retired.
- Before any user id goes into `CLAUDE_CODE_LANE_USER_IDS`, internal ones included, these release gates must be met:
  - Instafy has recorded that it accepted Anthropic's Commercial Terms or has another agreement with Anthropic, as it now has: on 2026-11-19 the maintainer confirmed that Instafy has accepted the Commercial Terms;
  - D22's exec-policy rule has shipped (phase 4), as it now has;
  - D22's direct forms are closed: every direct launch that 1.2 and D22 list as one the prefix rule misses is refused in every Codex session the runtime starts on the person's computer, and a test covers each form. Built (D-M): a managed `PreToolUse` hook in the same host-supplied requirements bundle, run by runtime-agent's own executable, which parses the command as Codex's shell parser does, walks every command in it (pipelines, redirections, substitutions, heredocs and nested `sh -c` scripts included), skips variable assignments, unquotes the name, expands a leading `~` or `$HOME`, and refuses any spelling of `claude`. Codex accepts managed hooks from the bundle and runs them before every command, a code-mode cell's included; the end-to-end proxy test confirms it through a real turn (8). The two cases this gate named are closed too. Isolated tool workers keep hooks on, and their hardened loader admits only managed hooks (`allow_managed_hooks_only`), so they run the guard and no hook the workspace or the person wrote. The hook refuses a shell that would read its commands from the session's input, so no terminal session the turn opens is a shell to write `claude` into. On Windows, which has no lane (D18), only the rule holds;
  - the hosted Studio whose manifest lists the module is deployed (5.1, D-E). Built: packages/frontend/hosted/hostedFrontendFeatureManifest.ts lists it, the two release guard tests allow it (scripts/release/web/build-hosted-web.test.mjs and scripts/release/web/workflow-guard.test.mjs), and docs/Web-Release.md says what that manifest composes. The deployment is the maintainer's. Until then a packaged Desktop shows no lane, and a hosted page words a lane turn as an ordinary one, though it never resends, retries or titles it (5.6);
  - the brand and wording review (D28, phase 0) has checked every lane string as built, the speaker, starting and note lines included, and has settled what the consent text says of auto memory and of directories the person's own settings add, which the text has named since 2026-11-18 (4.2, B.4);
  - the short opening section that 7.4 asks for is written, as it now is ("For people and operators").

  The owner's decision of 2026-11-13 (1.2) takes the place of the written sign-off on 1.2's risks that earlier drafts listed here.
- Measure what process tracking costs on a release build of runtime-agent, with the ignored test of 3.6, and decide whether the cheaper tracker comes first (D-F). Done on 2026-11-18: 38% to 53% of one core with 730 to 840 processes, about 92% of it system time. The cheaper tracker need not come before internal ids, but it comes before the switch widens. It was built the same day: 0.3% to 0.6% of one core on macOS (3.6).
- Set `CLAUDE_CODE_LANE_USER_IDS` to internal ids. Phase 0 items 1-3, 5, 11 and 12 must hold, item 6 must show that `claude` exits with code 143 on SIGTERM and is not killed by the signal, which a shell would also report as 143 (3.6), item 7 must show what 2.7's resume-miss handling expects (a missing-session error before `init`, in an error `result` or on stderr, that differs from other startup failures), and item 4 must hold or D30's fallback must be built. Item 10 must show that a `-p` run writes nothing under `.claude/`, or the pre-flight must first get a rule for those files (3.9); its result is also checked against the lane filter (3.8). Item 9 has no pass or fail; its result is recorded and checked against the kill path (3.6). If item 2 or 12 fails, do not enable; revisit the design. Appendix B records where each item stands after the run of 2026-11-16 (B.2), and B.4 lists what is still to be done before this step. D5's alternative needs a phase of its own first, because it changes the never-passed list (`--add-dir`, 3.3), the working directory (3.3), the `cwd` launch check (3.6) and the argv test (8).
- On macOS, run runtime-agent's tests (8), which public CI runs only on Linux (.github/workflows/build.yml:1765-1790): the library suite, the lane's integration targets and `proxy_integration codex_never_starts_claude::`. Done on 2026-11-19 at main's c558b2178, on an M1 Max with macOS 26.6.2: everything passes. The library suite passes 2,200 tests, with the 3 that run only by hand ignored (3.6's cost measurement, the process tracker's fork stress test and a skill-pack smoke test that needs installed packs). `claude_code_lane` passes 18, `claude_code_supervision` 46 and `claude_code_live` 7, its real-`claude` test ignored, and `codex_never_starts_claude::` passes its one test. Run the live suite on each Claude Code version you support (`INSTAFY_CLAUDE_CODE_LIVE=1 cargo test --manifest-path packages/runtime-agent/Cargo.toml --test claude_code_live -- --ignored --nocapture --test-threads=1`, by hand, on your own Mac and Claude account), record its results with the version in an appendix, and raise `CLAUDE_CODE_LANE_VERIFIED_THROUGH` in a reviewed change. Done for 2.1.325 on 2026-11-19: every item the suite checks holds (Appendix C), and `CLAUDE_CODE_LANE_VERIFIED_THROUGH` was already 2.1.325, raised with the floor (B.4 entry 1). The items it leaves to a person stay open (C.3). It checks Phase 0 items 1-7 and 9-12 itself and prints the items a person checks by hand: item 2's Project-instructions variant, item 3's `ENABLE_CLAUDEAI_MCP_SERVERS` comparison, and items 8, 13 and 14. Its turns that end as a lane turn does, item 5's included, stop `claude` where the lane would: at the `result` that ends the turn, at a failed launch check, or once the follow-up wait runs out, which the suite asks through the same helper as runtime-agent's supervisor, `supervise::FollowUpWait`, with the same 15 s grace and five restarts (3.6); a `claude` that exits by itself during that wait with 0, or with 1 after a last `result` that was an error, ends the turn there, as in the lane. Its item 5 fails when `claude` printed, after the `result` the turn ended at, a `result` that could have been the reply, or when a subagent's follow-up `result` is not the one the reply came from; a background command's follow-up, a peer message's turn and, once a task event has named a `run_id`, a `task-notification` `result` that names no run, such as a Monitor watch's event turn, count for neither, and another run would not make a FAILS hold. Otherwise it holds only when a `task_started` named its task and type, a `task_notification` its task, and every task list an id for each task it lists, at least two results were read, the last `result` came after the task's notification, and the reply carries the subagent's answer; anything less is UNCONFIRMED, which fails the suite too (A.2). The check does not know held turns (3.6): a held `result` that named the subagent's run would count as a follow-up the reply did not come from. Item 5's prompt starts one subagent and no other task, so the subagent's notification has no other one to be held for.
- Then widen the switch. The cheaper tracker this step waited for is built (3.6, D-F).

---

## 10. Remaining decisions, with proposed defaults

- **D1. Which agent:** only the sender's own @octo. (Replaced by D32 in version 2.)
- **D2. History in the prompt:** none. Continuity comes only from Claude Code's own session. (Version 2 keeps no history and sends the turn's text as dispatch builds it, D42.)
- **D3. Permission mode:** `acceptEdits` with permission prompts off.
  - Honouring the person's own `defaultMode` is rejected: Manual is useless here, and `bypassPermissions` is unsafe in a shared folder.
  - A per-turn read-only option (`plan` mode) can come later.
- **D4. Setting sources:** `user`. The alternative, no sources at all, is more locked down but drops the person's allow rules, so most Bash steps would be declined.
- **D5. Working directory:** the space's folder. Bash, git context and Claude Code's per-project sessions all depend on it. On a computer that runs turns at once, a clone of it of the turn's own (11.23, D55).
  - The alternative is an empty, runtime-owned directory with `--add-dir <folder>`. By Claude Code's documentation, the working directory, not `--add-dir`, decides which project settings and hooks apply. That keeps the folder's settings hooks, `env` and `apiKeyHelper` out, but not everything: Claude Code still loads an added folder's `.claude/skills/`, `.claude/commands/`, `.claude/agents/` and the `enabledPlugins` and `extraKnownMarketplaces` keys of its settings. Skills, commands and subagents from an added folder load through the `project` setting source, so the alternative still needs `--setting-sources user` and the pre-flight.
  - Its costs: Bash starts outside the folder, and there is no git context.
  - Adopt the alternative if Phase 0 shows that `--setting-sources user` lets project settings in. On 2.1.325 it kept them out, with the caveats B.2 records for item 2.
  - With either working directory, the project CLAUDE.md does not load under `--setting-sources user` (3.5). A lane turn therefore works without the space's CLAUDE.md conventions unless the person's message asks Claude to read them.
- **D6. A space with its own Claude Code configuration:** allowed since 2026-11-19.
  - Until then the pre-flight (3.9) refused a space that tracked any `.claude` path or held a `.claude` or `.mcp.json` at its root. This decision planned to allow such a space only for versions at most `CLAUDE_CODE_LANE_VERIFIED_THROUGH`.
  - The maintainer chose a smooth setup instead. The refusal kept the lane out of most repositories of people who use Claude Code, and a version gate would refuse them again after nearly every Claude Code release.
  - What keeps a space's configuration out now:
    - the flags (3.3), which Appendix C showed on 2.1.325, with controls that load each kind of configuration when the flags are off;
    - the launch checks (3.6), which stop a turn whose `init` names the space's output style, or every skill, agent and command it defines;
    - a daily check that runs the live suite's isolation items against the newest Claude Code release with Instafy's own API key (8). It is built separately and needs that key.
  - The remaining risk: if a release stopped honouring `--setting-sources user`, the space's `SessionStart` hooks would run once before the launch checks stop the turn, until the daily check catches it and the floor rises.
  - A deeper tracked `.mcp.json`, such as this repository's `claude-plugin/instafy/.mcp.json`, belongs to a plugin and was never refused.
- **D7. MCP:** none. The lane passes a strict, empty MCP config plus `ENABLE_CLAUDEAI_MCP_SERVERS=false`. Instafy cannot pass the person's own MCP servers without reading their config.
- **D8. Claude Code's own subagents (`Agent`, formerly `Task`):** allowed, inside the one supervised process tree. If the owner counts them as fan-out, pass `--disallowedTools Agent`, and move that one flag out of 3.3's never-passed list and its argv test. That restricts tools, not sign-in. The cross-session and account tools that 1.2 lists as open (`SendMessage`, `ListAgents`, `RemoteTrigger` and the rest) are the same kind of choice, with the same cost to the never-passed list.
- **D9. The person's Instafy CLI session.** (Version 2 runs every turn of a Claude Code agent, whoever started it, so the gap below is no longer one: D32.)
  - Default: Claude Code's tools can reach it only as the person's own permission rules allow. Instafy gives the turn no instructions (3.5), so nothing asks Claude not to start turns or automations from it. The controller's fences refuse a second lane turn only while the first is queued or leased. After it ends, a process the turn left behind or set up (a helper that escaped it, D27, or a launchd or cron entry), or a teammate's script that the person's allow rules ran, can post a claimed message to the idle computer with the person's saved `instafy login` session, and the gate admits it as their own: a lane turn nobody typed. A signal the computer holds cannot tell that process from Instafy Desktop, since it runs on the same computer; D29 names the proof that would narrow this. Decided by the owner on 2026-11-13: v1 builds no such proof and accepts the gap, which 1.2 lists. A lane turn that something other than the person starts is a later feature, offered only for an API-key or cloud sign-in (1.2).
  - Alternative: put an `INSTAFY_CLAUDE_CODE_TURN` marker in the child's environment, which the CLI honours by refusing chat sends, turn starts and automation changes. This needs an `@instafy/cli` changeset, and it is defence in depth only, since a process can drop a variable.
- **D10. Model:** the person's default. No picker.
- **D11. Turn limits:** 45 minutes of wall-clock time (2700 s, configurable from 60 to 3000 s) and 15 minutes without an event. The cap keeps the end-of-turn save within the lifetime of the job's internal workspace token, which is minted once at lease and never renewed (3.6). A workspace-token renewal like the proxy-token renewal is the later way to allow longer turns.
- **D12. Start window:** (replaced by D33 in version 2) 60 s, the same as the device-grant window. Because a busy computer is refused at send (G7), the window covers only lease latency.
- **D13. Concurrency:** (version 3: one running turn per Claude Code login, any number waiting, D46; version 2: one running turn per person, 11.18) one active lane turn per person, across all spaces. A busy computer is refused with 409, never queued.
- **D14. Stop and steer:** any member with write access may stop; nobody may steer.
- **D15. Resume:** same conversation, agent, person and runtime registration. Desktop never asks for an earlier runtime id, so the controller gives every runtime start a new one (RC/runtime/token.rs:442-451; DA/main.ts:3097-3107). Quitting Desktop, switching spaces or Instafy users, or turning the lane on or off therefore ends continuity, and the next lane turn starts a new session. A failed resume resets the session and runs nothing by itself. The lane never passes `--fork-session`, so `--resume` reuses the stored session id, and a resumed turn writes into that session. A stopped turn saves no state, so the next turn resumes the same session and continues from the stopped turn's partial work, as it would in the person's own terminal after an interrupt. A stopped first turn stores no id, so the next turn starts a new session (2.7).
- **D16. Usage shown:** tokens only, in Details. No cost.
- **D17. Attachments and `/` messages:** refused in v1.
- **D18. Platforms:** macOS Desktop only in v1; Linux and Windows advertise no capability (3.2). Linux Desktop can follow once the live suite has run there. Windows later, since it needs a per-job tree kill and handling of `.cmd` launchers.
- **D19. Where the choice is offered:** (replaced by D35 in version 2) only in the Desktop composer. No sends from web or phone to the computer in v1. The controller cannot verify the client, so this is a UX limit.
- **D20. Speaker:** decided by the owner on 2026-11-12: the reply stays @octo's, with the plain-text line "Ran on {Name}'s own Claude Code, on their computer" (5.7). Its sender reads "Ran on your own Claude Code, on your computer" (D-H). The alternative, a "Claude Code" speaker identity, risks suggesting that Anthropic built or partners with Instafy, which Anthropic's terms forbid (D28).
- **D21. The `.claude/` exclusion:** lane saves only. No global publish rule, and no `.git/info/exclude` entry, which would also keep new `.claude/` files out of Codex turns.
- **D22. Codex on Desktop running `claude`.**
  - The embedded Codex runs with full access (RA/codex.rs:13630-13632) as the person's OS user, so an automated or Instafy-written Codex turn could already run their signed-in `claude` today.
  - Decided on 2026-11-13: a harness-level exec-policy rule in the embedded Codex that forbids `claude`. Only isolated workers and granted turns load their config through `load_hardened_codex_config`, whose overrides already set where exec-policy rules come from (RA/codex.rs:6798-6803). Every other Codex turn, automations and goal wake-ups included, loads through `load_runtime_codex_config` (6770-6784) or, after an error, a fallback (2047-2129), and none of these sets loader overrides. The rule must cover all of them.
  - This is a release gate in Phase 8, not an option. Without the rule, an automation, plan worker or goal wake-up that runs Codex on the person's computer can start their signed-in `claude` with text Instafy wrote, which limits 1-3 forbid (1.2). The owner decided on 2026-11-13 that Codex must not start `claude` in v1; what holds is what the rule covers, below.
  - As built, the rule is one forbidden `prefix_rule` whose first word is any of the 64 letter-case spellings of `claude`, since macOS folders ignore case. It lives in Codex's managed requirements, as the bundle the host supplies (`ConfigBuilder::cloud_config_bundle`), which every loader builds from. Requirements apply whatever the loader overrides say, an isolated session included; they outrank an `allow` rule in a user or project file; native subagents keep them; and the bundle adds to a system's own `requirements.toml` and managed preferences, replacing none.
  - **What the rule refuses.** `claude …` in any letter case; an absolute path to it, such as `/opt/homebrew/bin/claude …`, since Codex also checks an absolute program against the rules for its file name, unless a user or project rules file names that exact path or narrows the name with `host_executable`; and each such command inside a `bash -lc`, `zsh -lc` or `sh -c` script that Codex can split into plain commands, such as `cd app && claude -p …` or `claude -p … | tail`. The model is told: "This runtime does not let an agent start Claude Code. Do the work without it, and do not try another way to start it."
  - **Direct launches the rule misses, which the command hook refuses.** A script Codex cannot split is checked as one shell command, `/bin/zsh -lc '…'`. That matches no rule, and since a runtime's Codex turns never ask for approval, it would run. A script cannot be split when it holds a redirection (`claude -p "Review the changes" 2>&1 | tail -n 80`, `claude -p … > review.md`), a command substitution (`claude -p "$(cat task.md)"`), a heredoc, a variable set before the name (`FOO=1 claude -p …`), a quoted name (`"claude" -p …`), or a word with a glob, `~` or `$` (`claude -p "fix" src/*.rs`, `~/.local/bin/claude -p …`, `$HOME/.local/bin/claude -p …`; `~/.local/bin` is where the native installer puts `claude`). Only one level is split, so `bash -c 'claude -p …'` inside a splittable script escapes too. Text a turn writes into a terminal session it opened (`write_stdin` into a `tty` shell) passes no exec policy at all. Closing these was a phase 8 gate (section 9); the command hook closes them (D-M). The refusal text reaches the model only after a refusal, so a first try in one of these forms never sees it.
  - **The command hook.** Before each command (`exec_command`, a code-mode cell's included), Codex runs a managed `PreToolUse` hook from the same requirement, `runtime-agent --codex-claude-guard`, with the command on its stdin (RA/codex_claude_guard.rs). It reads the script with the bash grammar Codex's splitter uses and checks every command in it, wherever it sits, the nodes the grammar's error recovery leaves included. It refuses:
    - any spelling of the name: any letter case, quoted or escaped in part, split by a line continuation, after variable assignments, zsh's `=claude`, a path whatever its folders are written with (`~`, `$HOME`, a glob), a glob the name matches, braces that expand to it (`{claude,x}`), and a name only the shell knows whose text names `claude` (`$(which claude)`, `${CLAUDE_BIN:-claude}`);
    - the name behind a command that runs the next one: `exec`, `command`, `builtin`, `time`, `nohup`, `nice`, `timeout`, `env`, `sudo`, `doas`, `xargs`, `caffeinate`, `stdbuf`, `setsid`, `arch`, `coproc`, `unbuffer`, `noglob` and `nocorrect`, in any order; `find`'s `-exec` and `-ok`; `@anthropic-ai/claude-code` or `claude` as the package of `npx`, `bunx`, `pnpx`, `npm exec`, `pnpm dlx` and the like, or of a bare `pnpm`, `yarn` or `bun`; and the program or shell command `screen` or `tmux` runs;
    - a script handed on: a shell's `-c`, at any depth up to eight; a here-document or here-string a shell reads; what an `echo` or a `printf` prints into a shell's pipe; `eval`, `trap`, `alias`, `env -S`, `watch`, `script -c` and `tmux -c`;
    - a shell that would read its commands from the session's input, such as a bare `bash`, `zsh -l` or `exec sh`, and `script`, `screen` or `tmux` with no command and not detached: text a turn later writes into it would pass no hook. The model is told: "This runtime does not let an agent type commands into a shell it starts. Run each command with its own exec_command call instead."

    A script the grammar reads with errors, one nested deeper than eight levels and one over 256 KiB are refused when their text names `claude` as a word or, read as plain words, holds one that would start it, and so is hook input that is not JSON. A hook that fails, or takes longer than its 30 s timeout, lets the command run, which is Codex's rule for hooks, so the hook itself refuses what it cannot read, and what it cannot check within 5 s: the grammar can spend minutes on a few kilobytes written to be slow (16 KiB of `${` takes it five seconds, 64 KiB more than a minute). It answers with exit status 2 and the reason on stderr, which a shell's startup output cannot spoil. Each command now starts one short process first.
  - **Indirect launches, the accepted gap.** Another name for the same file, such as a link or the person's own alias or function; a program that starts it (`node cli.js`, a script file a command runs, a Python or Node script); a script that builds the name (`cla$X`, `$CMD`); a script another program prints into a shell (`cat task.sh | sh`, `bash <(curl …)`); text another program types into a shell (`tmux send-keys`), or a shell another program starts (`ssh localhost`); and a program Codex's own configuration starts without consulting the exec policy. The command hook also refuses three launches this list used to hold: a relative path (`./claude`), `env claude` and `npx @anthropic-ai/claude-code`. A turn can write a stdio MCP server's `command`, `notify` or a hook naming `claude` into `<folder>/.codex/config.toml`, which is both the runtime's default `CODEX_HOME` and the trusted project configuration, and every later ordinary Codex turn there starts it, unattended ones included. `/.codex/` is in the space's `.instafy/.git/info/exclude`, so a save never carries such a file to teammates. Neither a prefix rule nor a hook that reads the command can stop every indirect launch, and the owner accepted that remaining gap with the decision in 1.2.
  - The same access reaches the person's saved `instafy login` session. A Codex turn, an automation's included, can post a lane-claimed message with it, and G2 takes it as the person's. G7 refuses it only while a job is queued or leased on the target runtime, so a background process the turn leaves behind gets through, and so does a Codex turn on another computer that holds the session. Keeping the session out of Codex's environment would not help, because Codex can read the saved session wherever it is. Decided by the owner on 2026-11-13: v1 builds no per-send proof (D29), so this route stays open; 1.2 names it.
- **D23. `ANTHROPIC_API_KEY` as a project secret:** decided by the owner on 2026-11-12: allowed. The credential guard that ships in Phase 1 refuses only Claude sign-in material (section 6), so `ANTHROPIC_API_KEY` with an API-key value keeps working for every Codex job and app, as today. Limit 5 covers Claude sign-ins, and lane jobs get no secrets at all, whatever the guard does (2.5). The alternative is a broad guard that also refuses every `ANTHROPIC_*` and `CLAUDE_*` name, `CLAUDECODE` and every `sk-ant-` value. It goes further than the limits need and is a breaking change: spaces whose own app calls Anthropic's API with its own key lose that secret, including one already stored.
- **D24. Old Claude-shaped credential rows:** made inert at decode. An optional admin script revokes them.
- **D25. Binary authenticity:** not checked. Instafy runs only the path the person confirmed. A macOS code-signature check can come later.
- **D26. Network and configuration environment:** `detect` also captures `CLAUDE_CONFIG_DIR`, `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY` and `NODE_EXTRA_CA_CERTS` from the person's login shell, shows them in the consent dialog, and grants them with the binary path. runtime-agent passes them only after validating `CLAUDE_CONFIG_DIR` and the CA file as it validates the binary (absolute; owned by the user or root; not group- or world-writable; not under the workspace root or the project folder), because `CLAUDE_CONFIG_DIR` decides which user settings and hooks load. As built, Desktop checks them the same way before it asks or grants, and names the variable it can't use (`shell_setting_unusable`, 4.1), since the runtime can only refuse the whole grant as `binary_unsafe`. Claude Code's user settings cannot set it, since they live inside it. A sign-in kept only in shell variables (`CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`) is still never passed: that is the price of limit 5, and 3.4's heading says so instead of saying it works. 3.4's never-passed list, its environment test, and the summary's and 7.1's 'sets no `ANTHROPIC_*` or `CLAUDE_*` variable' name `CLAUDE_CONFIG_DIR` as the one exception, carrying the person's own value.
- **D27. Escaping processes:** no hardening in v1 beyond tracking every 50 ms, as the isolated worker polls (3.6). A possible later step is a random per-turn marker in the child's environment, plus a scan of the person's processes for it at turn end. It is not the default because the scan reads every same-user process's environment.
- **D28. Brand:** plain-text statements that a turn runs Claude Code, with no logo. Anthropic's terms for products that run Claude Code forbid using the Claude Code name as part of an Instafy product or feature name, or in a way that suggests Anthropic built, endorses or partners with Instafy. So the README and public docs call the feature "local-engine turns" and say in plain text that such a turn runs Claude Code. Code and configuration identifiers that name the integrated tool (`claude_code_*`, `claudeCode`, `CLAUDE_CODE_LANE_*`, `engine = 'claude-code'`) stay unless the brand review says otherwise, since they name the tool inside code rather than an Instafy feature. The Phase 0 brand review checks every lane string, the speaker line (D20) included, against that rule before any of them lands. As built, the strings landed first, so phase 8 runs that review on every lane string before any user id goes into the switch.
- **D29. Proof of a foreground send beyond the person's session:** decided by the owner on 2026-11-13: none in v1 (D9, D22). Version 2 no longer asks who typed a turn (D32), so no proof is needed. Anything stronger needs a signal that only that computer holds. One minted through its runtime's agent token would turn away sends from other computers only; a per-send proof minted by Desktop's main process would also narrow the routes on that computer. That is a follow-up.
- **D30. Prompt delivery:** stdin. If Phase 0 shows that `-p` does not read the prompt from stdin, pass it as the final argv element after `--`, and accept that `ps` then shows it on this computer. Phase 0 item 4 showed that it does, on 2.1.325, so the fallback is not built.

### Decided while building

Decided on 2026-11-13, while the phases were built and reviewed. Code comments cite these ids.

- **D-A. A folder with no repository.** A space folder with neither `.instafy/.git` nor `.git` is refused before spawning as `preflight_failed`, since no turn there could save or say what it changed. The pre-flight refuses it at its start with a plain first line, and no longer walks such a folder (3.9).
- **D-B. Instafy's own seeded files and the import check.** The untracked-import rule does not apply to the root `AGENTS.md` and `INSTAFY.md`, which the Desktop scaffold commits only into `.instafy/.git`. They still follow every other import rule, and their own imports are walked with every rule (3.9).
- **D-C / D-V. A save that fails after a successful run.** The turn is not failed. The reply is delivered with the note "Claude Code's changes stayed on this computer and weren't saved to the space.", the redacted error goes in the `origin/apply-error` artifact, and `apply/files` lists nothing. A Stop that refused the save still ends as a stopped turn (3.8).
- **D-D. A runtime that registered with an older controller.** Accepted and documented, with no code change: such a controller keeps a runtime's self-reported `claudeCode` until the runtime registers again with a current one, so when the release is deployed again after a rollback, the switch stays empty until every runtime has registered again (2.11).
- **D-E. The hosted Studio's manifest.** Not changed while the lane is dark. Listing the module there needs two release guard tests changed, so it moves to phase 8, and a packaged Desktop shows no lane until then (5.1, 9). Done on 2026-11-18, ahead of the other phase 8 steps: the hosted manifest lists the module and its guard tests allow it, so the lane shows in a packaged Desktop once a hosted Studio built from it is deployed and the switch covers the viewer.
- **D-F. What process tracking costs.** About 74% of one core on a debug build with 770 processes, mostly system time. A release build, measured on 2026-11-18 on an M1 Max with 730 to 840 processes, costs 38% to 53% of one core, about 92% of it system time, so a release build alone does not make it cheap (3.6). Decided that day: the cheaper tracker does not come before internal ids, who are few and can say what it costs them, and isolated tool workers already pay the same. It comes before the switch widens past them, since otherwise every lane turn costs each person's computer that much for as long as it runs, and more where more processes run (3.6, 9). Built that day: on macOS an observation now reads only the tracked subtree, at 0.3% to 0.6% of one core where reading every process cost 37% to 59% on the same Mac, measured in turn (3.6).
- **D-G. Codes the build chose where the design named none.** 400 `claude_code_turn_engine_unknown` (2.1); 403 `claude_code_turn_starts_no_turns`, for a lane job's message that would start a turn (2.6); 403 `claude_code_turn_has_no_job_token` and `claude_code_turn_takes_no_secrets` (2.5); 403 `claude_code_turn_has_no_proxy` (2.9); 409 `claude_code_turn_takes_no_input`, for a steer (2.8); and 403 `claude_code_turn_not_person`, reason `queued` or `automation`, for the send queue and automations (2.9). Studio reads "Claude Code couldn't take this message." for any `claude_code_*` send refusal that 5.5 does not list.
- **D-H. The sender's own speaker line** reads "Ran on your own Claude Code, on your computer"; teammates read D20's (5.7).
- **D-I. Runtime refusals with no code of 5.5** (job shape, person, mode, markers, prompt, an unknown engine) fail uncoded, and Studio shows the "anything else" sentence. The controller's gate keeps them unreachable (3.1).
- **D-J. `bare_default`** follows 3.2 literally: a help line that says bare is the default gives it even when `--help` lists `--no-bare`. Phase 0 item 1 read the wording on 2.1.325, where bare is not the default and there is no `--no-bare` (3.2, B.2).
- **D-K. The build's other choices**, listed in appendix A, stand unless one causes a defect.
- **D-L. How the pre-flight reads a memory file's imports.** As raw text, never as Markdown: every `@` starts a word, and the word and each part of it that ends at ASCII punctuation is a candidate, as written, with its HTML comments removed, and with a link text's escaped brackets read as brackets (3.9). One linear pass, with a budget for each byte, a bounded word length and a bounded number of candidates, replaces the earlier line and CommonMark readings. The final review showed that those readings missed imports Claude Code's own Markdown makes (a code span in a list item, a fence line or an HTML tag that ends a paragraph in CommonMark but not in Claude Code's Markdown, an escaped character right after a word), and that a Markdown parser could be made to spend minutes, or gigabytes, on one memory file outside any budget. The raw reading finds every path Claude Code could import, and more.
  - The trade-off is false refusals. A word Claude Code never imports refuses every turn in the space when it names a path 3.9 refuses: a `@/tmp/…`, `@~/…` or `@../…` path in a code block, or `.env`, a part of `@.env.example`, for anyone with an untracked `.env`. A memory file with more than 4,096 characters after an `@` and no white space, and memory files whose candidates pass 20,000 in one pre-flight, as a few 1,000-character lines of minified JSON can, are refused as `preflight_failed`, also in code.
  - Cutting words only where Claude Code's Markdown can end a token would remove the `.env.example` case. That is a later choice.
- **D-M. The command hook for D22's direct forms** (2026-11-18). A managed `PreToolUse` hook in the harness's requirements runs runtime-agent's own executable before every Codex command and refuses each direct launch the exec-policy rule misses, and a shell that would read the session's input (D22). What it reads, refuses and leaves to the accepted gap is in D22. It is on for every Codex turn on a Unix runtime, hosted ones included, as the rule is: a hook for Desktop alone would leave the same turns open on another runtime the person connects. Isolated tool workers keep hooks on, managed ones only. Windows gets the rule alone, since it has no lane (D18) and no test of the hook. The price is one short process before each command of every Codex turn, which the 2026-11-13 decision below deferred while the lane was dark.

Also decided that day, while fixing what the review of the build found:
- The D22 rule ships as it is, with no per-command hook yet: a hook would start a process before every Codex command of every turn, now, for a lane that is dark. Closing the forms it misses is a phase 8 gate (D22, section 9). The hook followed on 2026-11-18, as phase 8 work (D-M).
- A teammate's Details for a failed turn keep the steps, not the raw text (5.5).
- The startup probe has one deadline for its three commands (3.2).
- The lane's shared lists and one recorded lane job payload live in runtime-contracts, and every package tests against them (2.6, 8).
- Studio words `claude_code_runtime_not_ready` by its reason (5.5).
- Two behaviours are documented, not changed: teammates get a lane turn's streaming reply draft, as for any turn on `main` (5.7), and Desktop trusts Studio's session as the key of the local consent record (4.1).

---

## 11. Claude Code as an AI provider (version 2)

Decided by the owner on 2026-11-19. This section is the design of version 2. Where it and sections 1-10 differ, it wins, and each phase of 11.17 rewrites the sections it changes as it lands. Until then, sections 1-10 describe version 1 as built and dark.

### 11.1 The decisions

Anthropic's support page on Claude plans in other tools (support.claude.com/en/articles/15036540, read on 2026-11-19) says that `claude -p`, the Agent SDK and third-party apps may draw from a plan's subscription limits. After reading it, the owner decided:

1. **Scope.** All of a person's own agent turns may run on their own Claude Code: the messages they type, their automations, goal wake-ups, queued and automatic resends, hand-backs, plans and evaluations. A teammate's message never runs on someone else's Claude Code.
2. **How it is chosen.** In the owner's words: "this is not octo but any ai agent we create we should be able to use the 'claude code' ai provider like any other provider". Claude Code is a provider in an agent's AI settings, not a per-message choice for @octo.
3. **Computer off or asleep.** Due turns wait until the person's computer and runtime are back. Nothing falls back to Instafy AI.
4. **Priority.** Setting it up must be "incredibly simple and smooth".

Version 1's rule that the lane runs only messages a person typed (1.2, D9, D29) rested on a stricter reading of Anthropic's terms, and the support page replaces that reading.

### 11.2 What still holds

Anthropic's Claude Code legal and compliance page (code.claude.com/docs/en/legal-and-compliance, re-read on 2026-11-19) still applies, and Instafy's acceptance of the Commercial Terms is recorded (section 9, phase 8):
- **The binary stays unmodified, and no sign-in method is restricted** (3.2, 3.3, 4.1).
- **Instafy never reads, stores, refreshes, forwards or proxies a Claude sign-in.** The credential guard (section 6) and the lane's environment allowlist (3.4) stay as they are.
- **No one's requests run on another person's Claude Code** (11.5).
- **Nothing is resold or intermediated.** A lane turn costs no Instafy credits and holds no Instafy key (2.5, 2.6).

AGENTS.md's security invariants hold, with the two lane sentences of 7.1 rewritten as 11.16 says. How one turn runs stays as sections 3.2-3.9 describe it: the exact command, the environment, supervision, the end of the turn, saves, the pre-flight and redaction, apart from what 11.9-11.12 change. Also unchanged: the Codex controls of D22 and D-M, the switch `CLAUDE_CODE_LANE_USER_IDS` (2.11), the capability attestation (2.10), Stop and the steer refusal (2.8), and phase 8's release gates, which stay the owner's.

### 11.3 The choice: an agent's AI

- **Where.** Every agent's AI setting, @octo's included, offers **Claude Code** beside Instafy AI and the person's own connections, in the agent editor of Your AI (SC/CredentialsSettingsCard.tsx). It is offered only to a person the switch covers, which the space's runtime status already says (`claudeCodeLane`, 2.10). The setting is the account's, so it can be changed from any client; the agent's turns run on the person's computer either way.
- **Stored as** `user_agents.provider = 'claude-code'` with a null `credential_id`. `normalize_provider_id` (RC/ai_agents.rs) learns the value. Choosing a connection sets the provider from it, as today, and choosing Instafy AI clears both. Model and reasoning effort are not offered for a Claude Code agent and are ignored: Claude Code uses the person's own default model (D10).
- **Who may set it.** Only the agent's owner, through their own session, while the switch covers them; otherwise 403 `claude_code_turn_not_allowed`. Neither the service role nor a job token can set it.
- **The per-message choice is removed** (D35). Version 1's composer row "Claude Code for the next message", its token, the `turnEngine` claim and every guard that kept the claim out of queues, stashes and resends (2.1, 5.1, 5.2, 5.6) go. A person who wants Claude Code for some messages and not others makes a second agent that uses it, and mentions that agent.
- **Setup stays in Desktop.** "Claude Code on this computer" in Your AI (5.3) still finds the program and asks for the consent of 11.13, with its action renamed **Use Claude Code on this computer**. An agent can be set to Claude Code before any computer is set up: its turns wait (11.7), and the waiting row says how to set it up (11.14).

### 11.4 Which turns run on Claude Code

Every turn the controller starts for an agent whose provider is Claude Code runs on Claude Code: a message to it, a mention of it, a message in a chat where it is the active agent, a queued message when the queue drains, a resend by hand or by Studio, a run of an automation that uses it (which, on any engine, runs every turn in the `apply` mode, whatever mode it was saved with), a goal's wake-up and an ambient evaluation in a group chat (11.7). A turn sent in the read-only `plan_only` mode runs read-only (11.12). The text Instafy wrote for a turn reaches Claude Code as it reaches any engine (11.10): an automation's prompt, a goal's next step, and the participation or "nothing to report" instruction that the controller puts in front of an evaluation's text.

Some turns ask for what Claude Code cannot give. Dispatch refuses them with 422 `claude_code_turn_unsupported` and a `details.reason`, before anything is written, and never runs them on another engine:
- `browser`: a Personal or Shared Browser turn, or any turn that needs Instafy's browser (a `browserTransport`, a strict browser target). A hand-back continues a browser turn, so none reaches a Claude Code agent.
- `team_plan`: a team plan that names the agent as its lead or as a worker. A worker must keep to its write scope and report through Instafy's tools, and Instafy can hold Claude Code to neither (D40). A plan that names a Claude Code agent among its workers is refused when it is made, before any worker starts; dispatch's refusal of the lead's or a worker's turn is the backstop.
- `attachments`: a message with attachments (D40).
- `command`: text that starts with `/` once leading whitespace is removed, which Claude Code would read as its own command (3.9).
- `empty` and `too_long`: no text, or more than `CLAUDE_CODE_LANE_MAX_PROMPT_CHARS` (2.2, G5).
- `execution_mode`: a mode other than `apply` and `plan_only`, such as `approval_required`, which no runtime implements for the lane.
- `write_scope`: a write scope of part of the space's files, or one that must coordinate with other agents writing at once (`owned`, `coordination_required`), as a message that gives its agents owned paths, or a send to several agents that no person's message made, can get. Claude Code can be held to the whole space or to none of it: a `read_only` scope, which a message to several agents without a write gets, runs the turn read-only (11.12), and a person's message that names several agents and writes gives each the whole space, in turns (11.22).

A terminal command (`terminal_command`) is not an AI turn, and it runs as it does today. Instafy's own tools, such as web search through Instafy, previews, cards, questions to the person and Instafy's skills, are not offered to Claude Code. Its own tools and the person's own settings apply (3.3).

### 11.5 Whose turn: the owner rule

Agents are personal. `resolve_agent_targets` (RC/dispatch.rs) resolves every handle against the agents of the dispatch's person, and every path that starts turns dispatches as the person the turn belongs to:
- a send, as its sender;
- a queue drain, as the person who queued the message ("under the enqueuer's authority", RC/send_queue.rs);
- an automation's run, as the automation's owner (RC/automations.rs);
- a goal's wake-up, as the goal's owner (RC/conversation_goals/mod.rs).

A teammate who mentions `@reviewer` reaches their own `@reviewer`, or Instafy AI wearing that handle when they have none, and never someone else's agent. So a teammate's message can start turns only of the teammate's own agents, and when one of those uses Claude Code, it runs on the teammate's own Claude Code, on their computer.

This settles the open point of a shared agent in a team space: no agent exists that a teammate's message could run on someone else's Claude Code, so there is nothing to refuse or to move to Instafy AI.

**An agent's job never starts one.** An agent's job, a Codex turn's, reads what teammates wrote in a shared chat, so the words it would send could be theirs. So a Claude Code turn never comes from an agent's job: a send its job token makes to a Claude Code agent is refused (422 `claude_code_turn_unsupported`, reason `delegated`) before the busy chat's check could queue it, and its token cannot make an automation that selects one (a job's token can change only an automation's schedule or status anyway). An automation a job's token makes is marked as made by an agent's job (`madeByAnAgentsJob`, written only by the controller and dropped from any client's metadata), and its runs never go to Claude Code, even once its agent moves there: they are refused with a reason until its owner saves it themselves, with any save of their own session, which makes its words theirs. Automations made before this mark existed carry none; Instafy had no automations in production then, and the lane was dark. A browser turn's hand-back carries its record (`browserHandBack`), which L3 refuses as a browser turn. What runs on a person's Claude Code is their own: their messages, their automations and goals, and what dispatch starts for those. The gate and the lease still check it (11.6, 11.7): a lane job's person (`payload.user_id`) is its agent's owner and the dispatch's person, and only a runtime that person owns can lease it. A chat whose device grants name someone else keeps its own rule (`device_grants::starts_agent_turns`): another person's message there is recorded and starts nothing, on any engine.

### 11.6 Admission

`claude_code_lane::admit` runs in dispatch for each target whose agent's provider is `claude-code`, after the targets resolve and before anything is written. Its gates replace version 1's G1-G8:
- **L1. The switch covers the agent's owner.** Otherwise 403 `claude_code_turn_not_allowed`.
- **L2. The owner rule.** The agent's owner is the dispatch's person (`context.user_id`), as resolution guarantees, and the target has an agent id. A dispatch with no person never resolves a Claude Code agent.
- **L3. A turn Claude Code can take** (11.4).

Version 2 drops what version 1 checked for who sent the turn and where it runs: who typed the message, when, and from which session or client (G2, G3); that @octo is the one target (G4); the runtime named at send, its readiness and its idleness (G6, G7); one waiting turn per person (G8). It also drops the busy chat's refusal for the lane and every strip that kept the claim out of queues, resends, automations, goals and evaluations (2.9).

An admitted target's job has `engine = 'claude-code'`, no credential, no device grants and no runtime pin: `target_runtime_id` and `queued_runtime_id` stay null, whatever runtime the send named and whatever the agent's runtime preference for the space says. Its payload is 2.5's, and its run, messages and reply carry 2.1's stamps. Other targets of the same dispatch run as they would without it. A Claude Code target never counts as Instafy AI (no reserve, daily count, platform job record or hosted-runtime refusal) and never takes a credential. The dispatch-wide changes that version 1 made for its one lane target (2.3) become changes for each Claude Code target.

### 11.7 Waiting and leasing

**Waiting.** A lane job waits, queued, until a runtime can lease it. Nothing fails it for waiting: lane jobs leave the 60 s start window and its sweep step (`start_by_passed`), and nothing expires them. Anyone with write access can stop a waiting turn, which cancels it (2.8).

**The lease clause** replaces rules 1, 2 and 7 of 2.4. A runtime leases a lane job only when all of these hold:
- the runtime is in the job's space;
- it is private self-hosted, and its controller-attested owner is the job's `payload.user_id`;
- its attested `claudeCode` capability has `version` 1 and `ready` true;
- the person has no other lane job leased.

Hosted runtimes never lease one. The rest of 2.4 stays: a lane job is never batched, and gets no envelope, metering bind, model-facing token or history.

**One at a time per person.** A unique partial index on `(payload ->> 'user_id')` where `engine = 'claude-code' and status = 'leased'` replaces `agent_jobs_one_active_claude_code_turn_idx` (11.15). When two of the person's computers lease at once, the index refuses the second, which takes nothing that round. Any number of turns may wait.

**A turn that started runs once.** A lane job is leased once (`lease_attempts = 1`). A turn that is interrupted, because its runtime stopped, crashed or slept past its lease, fails as `claude_code_machine_stopped` or `run_once_interrupted` (2.9, 3.6), and nothing runs it again by itself: its partial work is in the folder and in its Claude Code session. A runtime stop now fails only the lane job that runtime leased. Waiting ones have no pin and keep waiting.

**Evaluations do not wait** (D38). An ambient evaluation asks the agent whether to join in now. When none of the person's runtimes in the space could lease it at dispatch, by the lease clause's runtime conditions and `runtime_not_dispatch_ready_detail`, its run is closed without a job, as `skip_managed_ai_ambient_participant` closes a managed participant's, with `claudeCodeSkipped: {"reason": "computer_away"}` on the run, and the agent sits that message out.

**No source piles up turns** (D39). An automation whose last run still waits for a computer skips its due run quietly and schedules its next one: the waiting run's own row already says that it waits. A goal's wake-up needs the chat's agent idle (`expected_lane_idle`, RC/conversation_goals/mod.rs), so it never adds a turn behind one that waits. A message to an agent whose turn waits goes to the send queue, as for any busy agent, and drains when that turn ends.

**A waiting turn keeps only its own person busy.** In a shared chat each person's agent is their own, though a handle such as `@octo` is shared. So a turn that waits for its person's computer, and every queued message of theirs behind it, holds up nobody else: the busy chat's check, the queue's drain and a goal's wake-up all leave out another person's never-leased lane turn and the entries parked behind it. Their own messages stay queued behind it, in order.

**The computer and the space.** Instafy Desktop runs one runtime, for one space, at a time (DA/main.ts). A waiting turn therefore runs once Desktop runs the turn's space on one of the person's computers where Claude Code is set up. Studio makes that one step (11.14).

### 11.8 Several computers

Any of the person's computers that runs the space with Claude Code ready may take the next waiting turn, and the first to lease it runs it (D34). One turn runs at a time for each person, across all of their computers. A session resumes on whichever computer holds it (11.9). Consent is given per computer and per Instafy account (4.2), so a computer the person never set up never runs one.

### 11.9 Sessions

Version 1 resumed a session only on the runtime registration that saved it (2.7), and every Desktop start registers anew (D15), so continuity ended whenever Desktop restarted. In version 2 the lane loader drops the runtime condition: it returns the latest lane session of the same conversation, agent and person. runtime-agent passes `--resume <sessionId>` whenever the id is a UUID. When `claude` reports the session missing before its first `init`, because the session is on another computer or the person removed it, the runtime starts `claude` once more in the same turn, without `--resume`, so a new session begins and the turn runs (D41). That second start is the only one a turn makes, and comes only after the first ran nothing. The failure code `session_unavailable` goes away. The saved state keeps its `runtimeId`, for Details.

### 11.10 The prompt

Claude Code receives `payload.prompt_text` on stdin, as dispatch builds it for any engine: the message, or for a message to several agents this agent's part of it; an automation's prompt; a goal wake-up's text. For a Claude Code agent, dispatch leaves out the mentions the text opens with, and the commas or colons after them (11.22). For an evaluation, the controller puts its participation instruction, or an automation's "nothing to report" instruction, in front of that text (RC/agent.rs `build_agent_evaluation_preamble`), which states the whole protocol without the skill file. The runtime adds nothing, as in 3.5. Messages others wrote in the chat are not included: Claude Code's own session carries the agent's earlier turns in the chat, and what teammates said to their own agents does not reach it. Giving a turn the chat's messages since its last turn is a follow-up (D42).

### 11.11 Plan limits on unattended turns

A turn that hits the plan's limit fails as `plan_limit`, with the reset time when Claude Code gives one (2.6, 5.5). Nothing runs it again by itself, and an automation's next scheduled run comes as usual. So that the person's other waiting turns wait for the reset instead of each starting and failing in turn (D37):
- runtime-agent then reports its capability not ready, with a new reason, `plan_limit`, and the reset time as `resetsAt` (RFC 3339, at most 7 days ahead; one hour from now when Claude Code gave none), and registers again;
- the lease clause leases no lane job to it meanwhile;
- at the reset time it probes again, and reports ready.

A Desktop restart forgets the hold. The next turn then fails at the limit, which sets the hold again. Registration attests `resetsAt` with the capability's other fields (2.10), and Studio words the person's waiting turns by it (11.14).

### 11.12 Runtime agent

- **`LaneJob::of`** (3.9) keeps the job shape (the engine, `lease_attempts == 1`, no envelope, controller token, grants or credential, and a workspace token that verifies), the person (`payload.user_id` equals the granted user) and the prompt rules, and adds 11.4's refusals of browser turns and attachments. It drops `input.kind == "person"` and the markers of who started a turn: unattended, automation, evaluation, retry, goal continuation and `dispatchContent`. It keeps refusing a team plan's markers, as a backstop for 11.4.
- **Execution mode.** The payload's `metadata.execution_mode` says it, as for any job, and the controller's payload allowlist (2.5) now keeps it. `apply` runs as 3.3 says. `plan_only`, the read-only mode a send can ask for, passes `--permission-mode plan` in place of `acceptEdits`, the launch check expects `plan`, the turn saves nothing, and the payload's workspace mode is `shared_read`. Any other mode is refused. A turn whose write scope is `read_only`, as the controller writes it for each target of a multi-agent send without write intent, runs read-only the same way; an absent or `unscoped` scope applies, and any other scope is refused before spawning (3.9).
- **Resume** as 11.9 says, and **plan limits** as 11.11 says.

### 11.13 Desktop

The grant, its checks and the runtime's environment stay as they are (4.1-4.5). The consent dialog says what version 2 runs:

> **Use Claude Code on this computer for {email}?** Instafy Desktop will start the `claude` program on this computer, signed in the way you signed in to it yourself, for the turns of your agents whose AI you set to Claude Code: your messages to them, and the turns they take while you're away, such as their automations and their next steps toward a goal, whenever this computer runs the space. It runs under Anthropic's current terms, and that sign-in may bill your Claude plan or your own API or cloud account. Only your own agents' turns run here, one at a time, never anyone else's. Instafy gives Claude Code the words of each turn: your message, or what Instafy wrote for that turn, such as an automation's prompt. Everyone in the space can read the steps it takes and its replies. Claude Code uses your own Claude Code settings, including what you've allowed it to run without asking, except that it changes files without asking, whatever your own setting says, in this space's folder and in any other folder your Claude Code settings let it work in, and skips anything else that would need your OK. It can also write to Claude Code's memory for this folder, which your later Claude Code sessions here load, in Instafy or in a terminal. What others wrote in this space's files can steer it within those settings, also in turns nobody watches: it may copy files kept only on this computer, such as `.env`, into its reply or into files saved to the space, run the space's code through commands or hooks you've allowed, and put their words into that memory, where your later sessions read them. Instafy never reads, stores or sends your Claude sign-in. Only turn this on if the Claude account signed in on this computer account is yours.
>
> Buttons: **Use Claude Code** / **Cancel**

The consent record now keeps the version of the text it was given for (`consentVersion: 2`), and a record without it counts as not given, so no turn of version 2 runs on version 1's words. No one has agreed to version 1's text outside development, since the lane has never been on.

### 11.14 Studio

- **The agent editor** offers Claude Code (11.3), with the line "Runs on your own Claude Code, on your computer. Its turns wait while your computer is off." In Desktop on a computer where Claude Code is not set up, it adds the way to set it up: Your AI's "Claude Code on this computer".
- **Waiting.** While a lane turn's job is queued, its row reads "Waiting for your computer…" for the agent's owner, "Waiting for {Name}'s computer…" for everyone else, and, while a plan limit holds (11.11), "Waiting for your Claude plan's limit to reset at {time}…". For the owner it adds what makes the turn run: in Desktop, "Start this space on this computer to run it." with the existing Start action, and anywhere else, "It runs when Instafy Desktop runs this space on your computer." Once the job is leased, the row reads "Starting Claude Code on …" as 5.7 says. Stop works as for any turn.
- **Starting the space** (D44). In Desktop, on a computer where Claude Code is set up, when the person opens a space where a turn of theirs waits and Desktop runs no runtime, Studio starts the space on this computer by itself, as its Start action would. When Desktop runs another space, the waiting row offers Start, which asks before it replaces that runtime (4.4).
- **Removed:** the composer's per-message choice and every guard that served it (5.1, 5.2), "Send again with Claude Code", and version 1's exclusions that kept a lane turn from being resent or retried (5.6). A lane failure offers Try again as any failure does, and the resend goes to the same agent, so to Claude Code again. Studio's automatic resend still passes over lane failures, since none of their codes clears by itself within seconds.
- **Your AI's row** (5.3) keeps Find, Locate…, the consent and Turn off, and loses its per-message wording. Turning Claude Code off on a computer leaves the agents' choice as it is: their turns wait for a computer where it is on.
- **Sentences** (5.5) for the refusals of 11.6 and the new not-ready reason. The sentences of removed codes go: `claude_code_turn_not_person`, `claude_code_turn_not_plain`, `claude_code_conversation_granted`, `claude_code_turn_active`, `claude_code_machine_busy`, `claude_code_runtime_not_ready`, `claude_code_turn_engine_unknown`, the lane's `dispatch_lane_busy`, `start_by_passed` and `session_unavailable`. The speaker line (5.7) stays, now on any agent's reply.

### 11.15 Migrations

Ordered and additive, as supabase/MIGRATIONS.md asks, each in a file of its own with its lightest lock:
- create the unique index `agent_jobs_one_running_claude_code_turn_idx` on `public.agent_jobs ((payload ->> 'user_id'))` where `engine = 'claude-code' and status = 'leased'`;
- then drop `agent_jobs_one_active_claude_code_turn_idx`.

`agent_jobs_engine_check` (2.1) stays: a version 2 lane job still has no credential, grants or plan role, and dispatch always records `trigger_received_at`. `user_agents` needs no change, since `provider` has no CHECK.

### 11.16 What 1.1, 1.2 and the rules become

**1.1.**
- "No turn whose text Instafy wrote" becomes **"Only the agent owner's own turns, on their own computer"**: the owner rule (11.5), L2, the lease clause's owner condition and the runtime's person check (3.9).
- "One turn the person starts, in the foreground" becomes **"One turn at a time per person, each run once"**: the running index, the lease clause, lease once, and no automatic rerun of an interrupted turn (11.7).
- "Claude Code works on the person's own request. No Instafy system prompt." keeps "no system prompt": no system-prompt flag, and nothing the runtime adds. It now names the text Instafy writes for a turn (11.10).

**1.2.**
- "Who typed the message" and "Which client sent it" go: version 2 asks neither, and there is no claim.
- New, **unattended turns**: turns run while the person is away, so what 1.2 says a teammate's words in the space's files can do also happens in a turn nobody watches. The consent says so (11.13).
- The rest stays: whose Claude login it is, a teammate's words in the folder, Codex on the same computer, processes that escape, Claude Code's reach beyond the turn, and unverified behaviour. D22 still keeps Codex from starting `claude` itself, with flags that would drop the lane's safeguards.
- 11.1 replaces the owner's decisions of 2026-11-13 on D9 and D29. D22 stands.

**AGENTS.md** (7.1), changed in the controller phase:
- The proxy exception reads "a local-engine turn: a turn of an agent whose owner chose Claude Code as its AI, which runtime-agent on that owner's own computer carries out by starting their own signed-in, unmodified `claude`", and "sends it nothing but the turn's own text".
- The security bullet's last sentence reads: "A local-engine turn runs only for its agent's owner, on a computer that owner runs and set up, never for anyone else: keep every dispatch path's Claude Code targets behind `claude_code_lane::admit` and the lease's owner clause."

docs/Architecture.md's Local-Engine Turns section and the README's exception (7.2, 7.3) change the same way.

### 11.17 Phases

Each phase lands on its own and dark, since the switch stays empty, with its tests and the sections of this document it changes.
1. **Design:** this section.
2. **Controller:**
   - the provider choice (11.3);
   - per-target admission and its refusals (11.4-11.6);
   - the lease clause, the running index's migrations, the sweeps and the stop (11.7);
   - evaluations and automations (11.7);
   - the session loader (11.9) and `resetsAt`'s attestation (11.11);
   - removing the claim and its guards;
   - runtime-contracts' lists, with each package's copy of them;
   - AGENTS.md, docs/Architecture.md and README.md (11.16).
3. **Runtime agent:** 11.9, 11.11 and 11.12.
4. **Studio:** 11.3 and 11.14.
5. **Desktop:** 11.13.

Phase 8 (section 9) still turns it on, with its gates as they stand. Its live suite also runs a `plan_only` turn and a resume miss.

### 11.18 Decisions

- **D31. The provider.** Claude Code is an agent's AI provider (`user_agents.provider = 'claude-code'`), offered beside every other AI, @octo included (11.3).
- **D32. Whose turns.** Every turn of a Claude Code agent, whatever started it, and only its owner's (11.4, 11.5). Replaces D1, D9 and D29.
- **D33. Waiting.** A lane turn waits, with no start window and no expiry, for a runtime of its person's in its space with Claude Code ready (11.7). Replaces D12.
- **D13, version 2. Concurrency.** One running Claude Code turn per person, and any number waiting (11.7). D46 replaces it with one per login.
- **D34. Several computers.** Any one of them; the first to lease a turn runs it (11.8).
- **D35. The per-message choice** is removed (11.3). Replaces D19.
- **D36. Consent** names unattended turns, and the record keeps its text's version (11.13).
- **D37. Plan limits** hold the person's waiting turns until the reset (11.11).
- **D38. Evaluations** never wait (11.7).
- **D39. Automations** skip a due run while their last run still waits (11.7).
- **D40. Not yet: team plans and attachments.** They are refused with a reason (11.4). A worker needs its write scope enforced, which a filter on its save could do, and attachments need a copy that Claude Code can read.
- **D41. Sessions** resume on any computer that holds them, and a miss starts a new session in the same turn (11.9). Changes D15.
- **D42. The prompt** is the turn's text as dispatch builds it for any engine, with nothing added. Others' messages in the chat are a follow-up (11.10). Replaces D2.
- **D43. Waiting shows** on the turn's row, worded by viewer, with what makes the turn run (11.14).
- **D44. Desktop starts the space** by itself only while it runs no runtime, and otherwise offers Start (11.14).
- **D45. Claude Code logins.** A login is a Claude Code configuration folder the person signed in to themselves, with Claude Code's own `/login`. Instafy keeps its id and the name the person gives it, never its folder or its sign-in, and each computer maps the login to a folder of its own, with consent for each login (11.19).
- **D46. Concurrency, version 3.** One running Claude Code turn per login, across all of the person's computers, and any number waiting. Replaces D13's version 2 (11.19). D56 replaces it (11.23).
- **D47. One computer, one turn at a time.** A computer runs one Claude Code turn at a time, any login each time, because two turns in one space's folder would mix their saves. Turns at once on one computer need a folder of their own for each turn, a follow-up (11.19). D54 replaces it (11.23).
- **D48. Backup AIs.** After its first AI, an agent may list up to 8 more of its owner's sign-ins and Claude Code logins, in order. Each turn runs on the first of them with room; an agent's waiting Claude Code turn moves only among the Claude Code logins next to the one it was sent to (11.20).
- **D49. Room.** The controller alone records that a sign-in reached its plan's limit, from the turn that reached it and, for a ChatGPT sign-in, from the usage its proxy reads, until the reset time, at most 8 days ahead (11.20).
- **D50. The turn that reached a limit** fails as before, and nothing runs it again by itself. A goal goes on, on the next AI with room, rather than stop. Running such a turn again on a backup, when it stopped before it acted, is a follow-up (11.20).
- **D51. Which sign-in ran a turn** shows only to its owner, by the name they gave it (11.19, 11.20).
- **D52. The capability, version 2.** `claudeCode` reports the program once and each login apart, and a runtime that reports version 1 takes no Claude Code turn (11.19).
- **D53. A message to several agents, in turns.** A person's message that names several of their agents and may change files, with no write scope for any of them, gives each agent's turn the whole space, whatever AI it uses, and runs the turns one after another, in the order the message names them (11.22). D57 runs the Claude Code agents among them at once (11.23).
- **D54. Turns at once on a computer.** A computer that can give each Claude Code turn a folder of its own runs up to 3 at once, on any of its logins, and none beside other work. One that cannot runs one at a time, in the space's folder. Replaces D47 (11.23).
- **D55. A turn folder.** On such a computer each Claude Code turn works in a copy-on-write clone of the space's folder. Its save merges into the space's folder: a path the folder still holds as the turn found it takes the turn's version, and a text file both changed merges three ways. Anything else keeps the folder's version, with the turn's on a recovery ref. Whatever else the turn changed goes in as it is, wherever the folder still holds what the turn found, even after a crash (11.23).
- **D56. Concurrency, version 4.** Instafy sets no limit per login: a login runs as many turns at once as the computers running them allow. Consent version 4 says so. Replaces D46 (11.23).
- **D57. A message's Claude Code turns at once.** A Claude Code agent's turn waits only for the earlier turns of the message's agents on other AIs, and every other turn still waits for every earlier one (11.23).
- **D58. "Then" keeps them in turns.** A message that asks for an agent's turn after the earlier agents', as "@alpha write a poem, then @beta translate it" does, keeps that agent's turn waiting for theirs, whatever its AI (11.23).

### 11.19 Several Claude Code logins

Decided by the owner on 2026-11-22: a person runs their work across several of their own subscriptions at once, Claude and ChatGPT alike, and manages them together; the owner confirmed that the providers' terms allow it for one's own accounts. This section is the first of two layers, several Claude subscriptions; 11.20 is the second, backup AIs. Each lands dark, since the switch stays empty (2.11), and 11.21 orders them.

**A login.** A Claude Code login is a Claude Code configuration folder (`CLAUDE_CONFIG_DIR`) on one of the person's computers that they signed in to themselves, with Claude Code's own `/login`, for example `CLAUDE_CONFIG_DIR=~/.claude-work claude` in a terminal. Claude Code keeps each folder's sign-in, settings and sessions apart, so each folder holds one subscription. Claude Code's usual folder, with no `CLAUDE_CONFIG_DIR` set, is a login too. Instafy signs nobody in. It records which folder is which login, and sets `CLAUDE_CONFIG_DIR` for the official, unmodified binary, as D26 already does for one folder (3.4). Desktop's checks read only the folder's owner and mode (4.1), and nothing in Instafy opens anything inside it.

**The person's logins (controller).** A login is a row of a new table, `claude_code_logins (id, user_id, label, created_at, updated_at)`: an id and a name the person gives it, and no folder, path, account or sign-in (11.2). A folder is a path on one computer, so the same login is set up on each computer with a folder of its own, while what belongs to the subscription, such as a plan limit, holds on every computer (11.20).
- **Routes**, for a person's own session only (`require_user_session`), never the service role or a job token:
  - `GET /me/claude-code-logins` lists them, oldest first: `{logins: [{id, label, createdAt}]}`;
  - `POST /me/claude-code-logins` with `{label}` adds one, only while the switch covers the person (403 `claude_code_turn_not_allowed`);
  - `PATCH /me/claude-code-logins/:id` with `{label}` renames one;
  - `DELETE /me/claude-code-logins/:id` removes one.
- **A label** is 1-60 characters once trimmed, on one line, with no control characters, and unique among the person's labels ignoring case (409 `claude_code_login_label_taken`). A person has at most 10 logins (409 `claude_code_login_limit`).
- **The first login** is the person's oldest. An agent that names no login uses it.

**An agent's login.** `user_agents.claude_code_login_id` names the login an agent's turns run on. The agent's owner sets it as `claudeCodeLoginId` with `POST /me/agents` or `PATCH /me/agents/:id`, together with `provider: "claude-code"` or on an agent that has it, and only to one of their own logins (422 `claude_code_login_unknown`). Choosing a connection or Instafy AI clears it, and so does deleting the login (`on delete set null`). A composite foreign key on `(claude_code_login_id, user_id)`, to `claude_code_logins (id, user_id)`, keeps an agent from naming another person's login, whoever writes the row. The agent list returns it as `claudeCodeLoginId`.

**Dispatch** writes each Claude Code target's job with the logins it may run on, in order, in a new column `agent_jobs.claude_code_login_ids`: the agent's login when it names one of its owner's, otherwise the owner's first login, otherwise none. 11.20 widens this to the agent's backups. The lane loader (2.7) looks for a session of the first of them. Dispatch stamps the run, and the person's message and prompt when every target is a Claude Code agent, with that first login too: `claudeCode: {"version": 1, "loginId": "<uuid>"}`.

**One turn at a time on each login.** The lease clause of 11.7 changes in two ways:
- The job's login is the first of its `claude_code_login_ids` that is still one of its person's logins or, when none is, their first login. A person with no login has turns that wait.
- The leasing runtime must attest that login as ready (`claudeCode.logins.<id>.ready`, below), and no leased lane job may hold it. This replaces the condition that no lane job of the person is leased.

The lease writes the login it took into a new column, `agent_jobs.claude_code_login_id`, and answers with it as the job's `claude_code_login_id`, beside `engine`. A unique partial index on that column, where `engine = 'claude-code' and status = 'leased'`, takes the place of `agent_jobs_one_running_claude_code_turn_idx`: when two computers lease a turn on the same login at once, the index refuses the second, which takes nothing that round. So one turn runs on each login at a time, across all of the person's computers, and turns on different logins run at once on different computers. A runtime that names no login, or a login the runtime does not attest, never leases a lane job. An ambient evaluation (11.7) runs only when one of the person's computers in the space attests as ready the login its job would take, by the same rule (`claude_code_lane::a_computer_is_ready`).

**One computer still runs one turn at a time** (D47). runtime-agent runs a lane job alone in its batch and leases nothing more until the batch ends (3.1), and Desktop runs one runtime, for one space, at a time (11.7). This stays: two turns in one space's folder would mix their changes in its git delta, so each turn's save would publish the other's half-done edits (3.8). A computer with several logins therefore runs its Claude Code turns one after another, each on whichever login its job names, while the person's other computers run turns on other logins, and Codex turns that go to the space's hosted machine run there alongside (2.4). Turns at once on one computer need a folder of their own for each turn, a follow-up, which 11.23 builds (D54).

**Readiness of each login (runtime agent).** Desktop grants the logins with the program, in a new launch value `INSTAFY_CLAUDE_CODE_LOGINS_JSON`: `[{"id": "<uuid>", "configDir": "/absolute/path" | null}]`, with `null` for the usual folder, at most 10 logins, each id and each folder once. `CLAUDE_CONFIG_DIR` leaves `INSTAFY_CLAUDE_CODE_ENV_JSON`, which keeps the other D26 values for every login, and the runtime ignores it there. The capture checks each folder as 3.2 checks a granted `CLAUDE_CONFIG_DIR`. A grant that is not well formed is not ready as a whole, as today (`binary_unsafe`); a folder that fails its checks makes only its own login not ready, with the same reason.
- **The probe** runs `--version` and `--help` once for the program, then `auth status` once for each login, with that login's `CLAUDE_CONFIG_DIR` and nothing else changed, the logins at the same time and within the startup probe's one deadline (3.2).
- **The plan-limit hold** of 11.11 is kept for each login: a turn that fails as `plan_limit` holds its own login until its reset time, and the person's other logins keep taking turns.
- **The capability** becomes version 2 (D52):
  ```json
  {"version": 2, "ready": true, "cli": "2.1.325", "verified": true, "partialMessages": true,
   "logins": {
     "<uuid>": {"ready": true, "planSignIn": true, "signedIn": true},
     "<uuid>": {"ready": false, "reason": "plan_limit", "resetsAt": "2026-11-22T18:00:00Z"}}}
  ```
  The top-level `ready` and `reason` are the program's, with the reasons a probe gives (`binary_missing`, `binary_unsafe`, `probe_failed`, `unsupported_version`, `bare_default`). Every granted login is listed. A login is ready only while the program is, and otherwise carries the program's reason or its own: `binary_unsafe` for its folder, or `plan_limit` with its `resetsAt` while its hold lasts. `planSignIn` belongs to each login, since each folder has its own sign-in (3.2). `signedIn` says how `auth status` exited, true for 0 and false for 1, and is absent when the probe could not tell. A sign-out still never makes a login not ready (3.2): such a turn fails as `not_signed_in`, and Studio says beforehand that the login is not signed in.
- **A turn** checks that its job's `claudeCodeLoginId` is one of the grant's logins, and refuses it with no code otherwise (3.9), since no lease hands out such a job. It probes the program and that login (3.2), and starts `claude` with that login's `CLAUDE_CONFIG_DIR`, or none for the usual folder.

**Attestation and status (controller).** Registration keeps only a version 2 `claudeCode`, rebuilt from its known fields (2.10): the program's `ready`, `reason`, `cli`, `verified` and `partialMessages`, and, for each login whose key is a UUID, at most 10 of them, its `ready`, its `reason` from the list, its `resetsAt` for `plan_limit` only and no more than 8 days ahead, `planSignIn` and `signedIn`. A version 1 capability, from a runtime older than this layer, is dropped, so that runtime takes no lane turn and its person's turns wait for a current one. The status route passes the same shape to the runtime's owner (2.10).

**Sessions.** The lane state that completion keeps (2.6) gains the job's login, `loginId`, taken from the job's column and never from the runtime. The lane loader (2.7) returns the latest state of the same conversation, agent, person and login. A session lives in one login's folder on one computer, so another login, or the same login on another computer, does not have it: a resume there misses, and the turn starts a new session (11.9).

**Consent covers each login (Desktop).** The consent record (4.2) becomes `{binaryPath, pathEntries, env, osUser, logins: [{id, configDir, consentedAt, consentVersion}]}`. `env` no longer holds `CLAUDE_CONFIG_DIR`, and each login gets consent of its own, in a native dialog that names it, with `consentVersion` 3. A record with no login whose `consentVersion` is 3 grants nothing, so no one's turns run on words they did not see.
- **The first login.** **Use Claude Code on this computer** (4.1) first asks the controller for a new login, named "Claude Code" unless the person names it, then calls `enable({loginId, label})`. Desktop shows the dialog for that login, with the folder Find read from the login shell's `CLAUDE_CONFIG_DIR`, or the usual folder when the shell sets none. While the lane is on, `enable` with no login confirms another program or new login-shell values, as today.
- **Another login.** `addLogin({loginId, label, folder})`, with `folder` either `"usual"` or `"choose"`. For `"choose"`, Desktop opens a native folder picker ("Choose the Claude Code folder you signed in to"). It checks the folder as 4.1 checks `CLAUDE_CONFIG_DIR`, refuses a folder that another login of the person's on this computer already uses, the usual folder included, then shows the consent dialog for that login. Studio passes only the login's id and label, never a path, and Desktop shows the label it was given, quoted, beside the folder it checked itself. The same method sets up, on this computer, a login the person added on another one.
- **Removing.** `removeLogin({loginId})` removes one login's consent. Removing the last one turns the lane off on this computer, as `disable` does.
- **The grant** (4.3) passes every consented login. A change to the logins changes the grant, so the runtime is replaced as for any consent change, and Desktop asks first while a turn runs (4.3, 4.4).

The dialog's text (11.13), for consent version 3, with the other sentences of 11.13 as they are:

> **Use your Claude Code login "{label}" on this computer for {email}?** Instafy Desktop will start the claude program on this computer, signed in the way you signed in to it yourself in this login's folder, for the turns of your agents whose AI is this login: your messages to them, and the turns they take while you're away, such as their automations and their next steps toward a goal, whenever this computer runs the space. It runs under Anthropic's current terms, and that sign-in may bill your Claude plan or your own API or cloud account. Only your own agents' turns run here, one at a time on each login, never anyone else's. … Instafy never reads, stores or sends your Claude sign-in. Only turn this on if the Claude account signed in to this login is yours.
>
> Program: …
> Claude Code folder: … ("Claude Code's usual folder" for the usual one)
> From your login shell: …

**Studio.**
- **Your AI** (5.4): the row "Claude Code on this computer" lists the person's logins, each with its name, its folder on this computer, and what this computer's runtime says of it: "Ready.", "Not signed in yet. In a terminal, run claude with CLAUDE_CONFIG_DIR set to this folder and sign in with /login." (for the usual folder, "run claude and sign in with /login"), "Reached its Claude plan's limit. Ready again at {time}.", or the program's sentence. A login that is not set up on this computer offers **Set up on this computer**. **Add a login** asks for a name and a folder (the usual folder or another one), then shows Desktop's dialog. Each login has **Rename**, **Remove from this computer**, and **Delete**, which first says "Agents that use it switch to your first login."
- **The agent editor** (5.2): with Claude Code chosen, a **Login** choice lists the person's logins, the oldest marked "(first login)", and saving sends `claudeCodeLoginId`. A person with one login sees no choice.
- **Waiting** (5.3): the plan-limit line reads by the turn's login, from the run's stamp, and the runtime's entry for that login.
- **Speaker** (5.7): the turn's person reads "Ran on your own Claude Code ({label}), on your computer" once they have more than one login, from completion's stamp on the reply (D51). Everyone else reads the line as today: a login's name is its owner's own, and Studio names only the viewer's own logins.

**What still holds.** Only the concurrency rule changes (D46). The owner rule (11.5), L1-L3 (11.6), the lease's owner condition, run-once, waiting, the credential guard (6) and the environment allowlist (3.4) stay as they are. A login is the person's own folder, set up on their own computer with their own consent, and since a teammate's message never reaches another person's agent, it never reaches their logins.

### 11.20 Backup AIs

The second layer: an agent keeps working when the subscription it runs on reaches its plan's limit (D48-D51).

**The list.** After its first AI, an agent may list up to 8 backups, in order, each one of its owner's own sign-ins: a connection (a `user_credentials` row, such as a ChatGPT sign-in) or a Claude Code login (11.19). The first AI must be one of those too, a connection or Claude Code: Instafy AI is no sign-in of the person's, and an agent on the person's default AI has no AI of its own to back up, so neither has backups.
- **Stored** as `user_agents.backup_ais`, a JSON array of `{"credentialId": "<uuid>"}` and `{"claudeCodeLoginId": "<uuid>"}`, empty by default; a check keeps it an array of at most 8.
- **Set** by the agent's owner, through their own session only, as `backupAis` with `POST /me/agents` and `PATCH /me/agents/:id`. Each entry must be one of their own live connections or logins (422 `backup_ai_unknown`), each at most once and none the agent's first AI (422 `backup_ai_repeated`). A Claude Code login among them needs the switch (L1, 403 `claude_code_turn_not_allowed`). Choosing Instafy AI or the default clears the list.
- **Read**: the agent list returns `backupAis` with only the live entries, in order. A connection that was revoked or a login that was deleted drops out of the list, and dispatch never uses it.

**Room.** A sign-in has room unless the controller knows it is at its plan's limit:
- `user_credentials.limit_resets_at` and `claude_code_logins.limit_resets_at` say until when. Completion sets it when a turn on that sign-in fails at its plan's limit, to the reset time the turn reported, at most 8 days ahead, or one hour ahead when it gave none (11.11), and clears it when a turn on that sign-in completes. A time that has passed holds nothing.
- A turn reports the limit in an artifact, never in its text alone. runtime-agent adds `{"kind": "ai/usage-limit", "resetsAt": <seconds since the epoch> | null}` to a Codex turn that fails with Codex's usage-limit error (`UsageLimitExceeded`), and the `claude-code/failure` artifact of a `plan_limit` turn gains `resetsAt`. The controller reads them only for the job's own credential, or the login its lease took, and only from the runtime that leased it (2.6).
- A ChatGPT sign-in also has no room while the usage the proxy last read for it (`subscription_usage`) shows a window at 100% that resets later.

**Choosing the AI.** Dispatch walks each target's AIs in order, its first AI and then its backups, and takes the first with room. When none has room, it takes the one whose limit resets first.
- A connection becomes a Codex job on that credential, as an agent's own credential does today.
- A Claude Code login becomes a lane job: the target is a Claude Code agent for this turn, and L1-L3 apply (11.6). Its `claude_code_login_ids` are the stretch of consecutive Claude Code logins in the list that holds the chosen one, in order. So an agent whose first AI is Claude Code, and whose logins are all at their limit, sends its next turn to the ChatGPT sign-in that follows them, and a Codex agent whose sign-in is at its limit can send its next turn to a Claude Code login.
- Every rule that depends on whether a target is a Claude Code agent, such as dropping the runtime when every target is one (2.3), reads the AI chosen for this turn.

**Waiting turns move among logins.** The lease (11.19) takes the first of a lane job's logins that has room, by the controller's own record (no `limit_resets_at` ahead). When none has room, the job waits for the first reset. A login the leasing runtime holds for `plan_limit` without the controller knowing it (11.11) is not leased there, so such a job waits for another computer or for the record that the turn which reached the limit writes. So the agent's waiting Claude Code turns move from a login that reached its limit to the next login beside it, without waiting for the reset. A waiting turn never changes engine: one sent to Claude Code never becomes a Codex turn.

**After a limit** (D50). The turn that reached the limit fails as before, as a usage limit or as `plan_limit` (2.6, 5.5), and nothing runs it again by itself. What changes:
- Its failure, for the turn's person, says which sign-in reached its limit and which one the agent's next turns use: "{Sign-in} reached its plan's limit, so this turn stopped. {Agent}'s next turns use {next sign-in}." It offers Try again whenever another AI of the agent's has room, since a resend goes there.
- The agent's next turns use the next AI with room: messages to it, those queued behind the failed turn, its automations' runs, and its waiting Claude Code turns (above).
- A goal does not stop on it. When a goal's turn fails at a plan's limit that completion has just recorded, and the goal's agent now has an AI with room, the goal records its next step as after a finished turn (RC/conversation_goals), and that step runs on the AI with room, on a Claude Code login only under A.7's rule. Otherwise the goal is blocked, as today.
- Running the failed turn itself again on a backup, when it stopped before it acted, is a follow-up: as `turn_rate_limit_retry` does for a short rate limit, the same job could go back to the queue on the backup's credential. A Claude Code turn runs once (11.7), so only a Codex turn could.

**Which sign-in ran a turn** (D51). Dispatch stamps the run of each target that runs on a sign-in of the person's with `aiSignIn: {"credentialId": "<uuid>"}` or `{"claudeCodeLoginId": "<uuid>"}`, and `"backup": true` when it is not the agent's first AI. Completion stamps the reply with the sign-in the job ran on, the login its lease took for a Claude Code turn. The stamps hold ids only. Studio names them for their owner alone, from their own connections and logins, under the reply's header, once they have more than one sign-in: "Ran on {label}" or "Ran on {label}, a backup", and for a Claude Code turn the speaker line of 11.19. Everyone else sees no sign-in line, and nothing in a stamp names a sign-in for them.

**Studio.** The agent editor's **Backups** list (docs/Settings-UI.md): add one of the person's other connections and logins, reorder, remove. Your AI's list of agents names the first AI and the number of backups. The run failure for a usage limit names the next AI with room and offers Try again (5.5).

**What still holds.** A backup is the agent owner's own sign-in, so the owner rule (11.5) covers it as it covers the first AI. A Claude Code login is a backup only through the lane's own gates (11.6) and its lease (11.19), and a connection only through the credential checks every agent's credential passes (`usable_user_credential_id`, the credential guard of section 6). Nothing in a client's request can choose the sign-in a turn runs on: dispatch chooses it from the agent's own list and the controller's own records of room.

### 11.21 Phases of 11.19 and 11.20

Each lands on its own and dark, with its tests and the sections of this document and of docs/Settings-UI.md it changes:
1. **Design:** 11.19, 11.20 and D45-D52.
2. **Claude Code logins (11.19):** the table and its routes, the agent's login, the job's two columns and the running index's migrations, dispatch, the lease, attestation and status, the session loader, runtime-contracts' capability lists, runtime-agent's grant, probe, holds and turn, Desktop's record, methods and dialog, and Studio's row, editor, waiting line and speaker line.
3. **Backup AIs (11.20):** the agent's list, the two `limit_resets_at` columns, the two artifacts, dispatch's choice, the lease's room, completion's records, the goal's next step, and Studio's Backups list, failure wording and sign-in line.

### 11.22 A message to several agents

A person's message can name several of their agents and give each its own part, "@a do x, @b do y": dispatch splits a message that starts with a mention at each agent's mention, and each job gets its part (11.10). Until D53, such a message with write intent, which Studio and the CLI send by default, gave every agent `coordination_required` unless it named disjoint owned paths for each, which no client sends. Codex, own-key and Instafy AI agents then finished without changing a file, and a Claude Code agent among them refused the whole send (`write_scope`, 11.4). So the message worked for no AI.

**In turns (D53).** When a person's own message names two or more agents, may change files (`writeIntent`), and gives none of them a write scope of its own, each agent's turn gets the whole space (`unscoped`, with `inTurns: true` in its write scope), and the turns run one after another, in the order the message names them:
- Dispatch records on each agent's job after the first the jobs of every agent named before it, `agent_jobs.after_job_ids`, in the transaction that queues them. It stamps the job's run with those runs and agents, `takesTurns: {version: 1, after: [{runId, agent}, …]}` (RC/message_turns.rs). A client's own `takesTurns` is removed.
- The lease and the idle poll pass over a queued job while any job it waits for is queued or leased. Once they have all ended, however each ended (completed, failed, expired, canceled), the turn may run, on whatever runtime and AI its agent uses. The requeue expiry is the one exception (below).
  - Since a turn waits for every earlier one, not just the one before it, stopping a middle turn while it waits never lets the next start beside the first.
  - Stopping the running turn lets the next go, and stopping the chat stops them all.
- Each turn starts where the ones before it left the space: its runtime moves the checkout to main before the turn, after the earlier turns' saves.
- A turn that has not started and still waits keeps only its own person's agent busy, as a waiting Claude Code turn does (11.7). The busy chat's check and the send queue's drain leave out a teammate's such turn, and that person's own later messages to the agent wait behind it.
- A runtime's stop unpins such a turn without counting it as interrupted. It gets no `requeuedAt`, so the requeue expiry never fails it for its own wait. When its turn comes it runs on any runtime of the space that can lease it, as any unpinned queued turn does.
- One ending takes the later turns with it: the requeue expiry's. A turn a runtime's stop requeues carries a stamp, `requeuedAt`, unless it is a later turn that still waits (above), and a requeue for a rate limit stamps its turn too. When the stamp is older than 15 minutes, no runtime of the space is live and no runtime limit wait of the space covers the turn ([Hosted Runtime Machines](Runtime-Machines.md#waiting-on-the-runtime-limit)), the expiry gives that turn up, and with it, in the same transaction and with the same words, the later turns that never started and still waited for it. Left queued, they would start by themselves whenever a runtime next appeared, hours or days later, after their person was told to send the message again, and that resend would wait behind them. Each takes the `requeuedAt` and `requeuedReason` of the turn it waited for, so it ends for the same reason. The message's one Instafy AI reserve comes back with them when none of its turns answered. A Claude Code agent's waiting turn is not given up this way: it stays queued for one of its person's computers (11.7), as before.
- Studio reads the stamp. While an earlier turn's run has not ended, the waiting turn's row reads "Waiting for @a to finish…", naming the latest earlier agent still running. Its queued run never goes stale meanwhile, and its own wait counts from when the last earlier turn ended.

Only a person's own message takes turns. These keep their own rules:
- a team plan, whose workers keep their own scopes;
- an evaluation, ambient or an automation's;
- the service role;
- an agent's job.

A message that gives any of its agents a write scope keeps the owned-path rules, and one without write intent still runs every agent at once, read-only. A browser hand-back that continues an agent's turn as a new job is not one of the message's turns, so it can run beside the next agent's turn. No Claude Code agent takes part in one, since a lane turn has no browser.

**Why one after another.** Two writers at once would mix their saves. A save is its folder's git-status delta, sent without the blob ids the origin could check, so on two runtimes the later save overwrites the earlier one's files, and on one computer two lane turns cannot share the folder (D47). In turns each agent sees the space as the one before it left it, and nothing is overwritten. The cost is time, since the turns never overlap. Running them at once, each in a folder of its own that is merged back afterwards, is the follow-up D47 names.

**Claude Code.** A Claude Code agent's turn in turns has the whole space, which Claude Code can be held to (11.4), so `write_scope` no longer refuses the message. Its turn waits for the earlier turn and then, as any lane turn does, for one of its person's computers (11.7). D46 and D47 still hold: taking turns only adds a wait. The runtime runs an `unscoped` turn as it always has (11.12).

**A Claude Code agent's words.** A part such as "@alpha create notes.txt," opens with the agent's own mention. Claude Code 2.1.325 reads a leading `@name` as another agent to hand the work to. In the first run on two logins, it called its ListAgents tool, which lists its person's own Claude Code sessions on that computer, found no "alpha", and only then did the work, saying so in its reply. So dispatch gives a Claude Code agent its text after the mentions of the message's own agents it opens with, and the commas or colons after them, whether the text is the agent's part or a whole message: "create notes.txt,". Any other leading `@word`, such as a person's name or a Java annotation (`@Override`), stays, with everything after it. The admission checks (L3) read those words. The text stays whole when nothing would remain, when what remains would start with `/`, which Claude Code would run as its own command (L3 refuses such text), and when the first mention runs into other text, such as "@alpha's". Other AIs keep the mention, since they are told who they are (D42 otherwise holds: nothing is added).

**The first runs** (2026-11-24, Claude Code 2.1.325). They used this change's own controller and runtime-agent, with an isolated database and the runtime's own origin, and no git remote, so nothing was published. Each sent one message to two Claude Code agents of one person, @alpha and @beta, on two logins signed in to two different Claude accounts.
- In both runs @alpha's turn was leased at once. @beta's waited, queued, with its `after_job_id` naming @alpha's job, and was leased 1 s after @alpha's turn ended, on the other login.
- Each agent got its own part, created its file with the right word, which its runtime applied to the space (`apply/files`), and replied under its own name.
- The first run ("@alpha create notes.txt containing only the word alpha, @beta create todo.txt …") gave each its part with its mention. @alpha looked for an agent named alpha first, as above, and ran 17 s.
- The second ("@alpha create one.txt …, @beta create two.txt …"), after the change above, gave each its words alone. @alpha ran 10 s and @beta 6 s, neither looked for another agent, and the replies said only what they had done.

**This change.** It lands on its own, with its tests:
- the bare `after_job_ids` column, in its own migration, which holds `ACCESS EXCLUSIVE` on `agent_jobs` alone;
- the write-scope plan;
- dispatch's records and a Claude Code agent's words;
- the lease's, the idle poll's, the busy checks' and the runtime stop's clauses;
- Studio's line and liveness.

The first runs used its first cut, whose `after_job_id` named only the job before. A review then found that a middle turn stopped while it waited let the next start beside the first, and the column became the list.

### 11.23 Turns at once

The owner's definition of done for 11.22 (2026-11-24) goes on: the Claude Code agents a message names run at the same time, several on one computer and on one login, since the person reuses the Claude account already signed in on their computer for many agents, and each turn works in a folder of its own whose changes reach the space's folder without overwriting anyone's. This section is D54-D58.

**What kept them apart.** D47 held a computer to one Claude Code turn: the lease's clause refused a runtime that held a leased lane job, and runtime-agent waited for each leased batch before it leased again, refused a lane job that came with other work, and gave every job the process-environment lock. D46 held a login to one running turn, by the lease's clause and a unique index. D53 ran a message's turns one after another. Consent version 3 said "one at a time on each login". And all of a computer's turns shared the space's folder, where a turn's save is its git-status delta: two turns there would save each other's half-done edits (11.19).

**A folder of each turn's own (D55).** On a computer that runs turns at once (D54, below), every Claude Code turn works in a copy of the space's folder, its turn folder. A turn cannot know whether another will start while it runs, so a turn that runs alone uses one too.
- **Made** after the pre-turn refresh, the scaffold and the controller's pages, as a copy-on-write clone of the whole space folder (`clonefile`, APFS). Tracked, untracked and ignored files are all there, and so is the repository: installed packages, local files such as `.env`, and the history. A clone takes a moment and no disk until a file in it changes: a folder of 51,503 entries cloned in 1.8 s on 2026-11-25.
- **Its place** is `<WORKSPACE_DIR>/.instafy-turns/<space id>/<agent id>`, with `-2`, `-3` after a name another running turn of the same agent holds. It is outside the space's folder, so no tool or watcher there sees it, and on the same volume.
- **Its repository** is fixed when it is made: its copy of the origin's `.instafy/.git`, else of the folder's own `.git` directory. So a `git init` the turn runs, or a tool that runs one, changes nothing of what Instafy reads. A space folder whose `.git` is a file, a linked worktree or a submodule, would share the person's real repository with its clone, so its turns get no turn folder: they run in the space's folder, one at a time.
- **Claude Code runs there.** The pre-flight (3.9), the starting status, held pages, the working directory (D5), the init check, the lane filter and the change list all read the turn folder. Claude Code keys its sessions by folder (`projects/<slug>`), and 2.1.325 resumes a session id from any folder: it looks in the current folder's sessions, then in those of the repository's worktrees, then in every project folder of the login (read from the binary, 2026-11-25). Since the folder is named by the agent, an agent's sessions, and Claude Code's memory for its folder, stay in one place.
- **What the turn changed** has two parts, both read against how the folder began:
  - **the files a save sends:** what differs between two trees of the folder's copy of the repository, as the turn began and as it ended, each through an index of its own (`git add -A`). Ignored files stay out, as a status delta leaves them out, and a commit Claude Code made in its copy counts as a change. A file whose name the origin's `/apply` refuses (a `:`, a trailing dot or space, a Windows device name) goes with everything else instead, since one such name would refuse the whole save, and a note says it was not saved. So do the files past what one `/apply` takes, which would refuse the whole save as well: in path order, each that would take those before it past 50,000 files and removals, 12 MiB of paths, the archive limit, or the folders an apply in this process can hold open to roll back. They are counted as `/apply` counts them, and a file counts toward the archive limit by the most deflate and zip could make of it, from its size alone, before any of its bytes are read: an eighth more and 128 bytes, its headers, and its name twice. A note names them too ("past what one save can take"), and the put of a turn that saves nothing, and a start's, leave them out the same way. Only the versions of files a save or a put sent go onto a recovery ref, so where the space's folder changed one of these files meanwhile, a name `/apply` refuses or one past what it takes, the turn's version goes beside it, unsaved, even in a space whose origin keeps history. It is named and made as a copy beside a file is below, and a save names it in a "Not saved: … (Claude Code's version is beside it, as …)" sentence. A copy that cannot be made keeps the turn folder for the next start. Claude Code's own files and files that hold a Claude key get no copy;
  - **everything else:** what differs between two walks of the whole folder, by kind, size and modification time, which a clone keeps. That covers ignored files such as `.env` or installed packages, Claude Code's own files, unpublishable files, and nested repositories.
- **The save merges** the first part (below). The second part goes into the space's folder as it is, wherever the space's folder still holds what the turn found, as a turn that ran there would have left it. Where the space's folder changed such a file meanwhile, it keeps its own version, and a saved turn's note says so. Nothing goes in through a link of the space's folder, such as a `node_modules` that points elsewhere: what is under it stays out, as a change the space made. So does a link or a file that the turn made of a folder: the space's folder keeps that folder, with every file in it. A new folder goes in whole, unless the space's folder already holds it, as when the save or a put made it there. Then that folder leaves the second part, and what is new in it goes in one by one. So a second part that waits never brings back a file the save sent, as long as the space's folder still holds that new folder when the second part is listed. In a turn that ends in this process, a change to a file of another chat's page goes back nowhere, whatever the file's name. Instafy's own `.bind` and `.git` folders are not a page's files. The second part waits behind the origin's own writes for the space folder's lock. When the folder stays locked all the same, or a copy fails, as on a full disk, what did not go in waits in the turn folder, and the runtime's next start brings it in. A turn that ends with a reply says so in a note.
- **It is removed** once its changes are in the space's folder, and the turn's versions of the files the space changed too are kept, in the background. Until then a record beside it says how it began, and later what is left of it. A process that stops mid-turn, by a crash or a forced quit, leaves the folder and its record, and the runtime's next start brings the turn's changes into the space's folder, unsaved, before it removes them. A start that finds only a waiting second part, or versions that nothing kept yet, does only that and puts nothing again. That start keeps Claude Code's own files and files that hold a Claude key off the put and the recovery ref, as a save does (3.8): they go in with the second part.

**The save of a turn folder.** It takes the workspace lease, as every save does, waiting up to 2 minutes while another save holds it, since another turn of the computer is often saving at the same moment. It sends each changed file with the blob id the space's folder held for that path when the turn began: `expected`, which the origin already checks on `/apply` (409 on any mismatch).
- A path the space's folder still holds as the turn found it takes the turn's version.
- A path that changed in the space's folder meanwhile, through another turn's save or the person's own edit, is merged three ways when all three versions are text: as the turn found it, the space's version now, and the turn's version (`git merge-file`). A clean merge is saved, with the space's version now as `expected`. A path that already holds the turn's version is left alone.
- Anything else keeps the space's version: lines both changed, a binary file, or a file one side deleted while the other changed it. The turn's version of such paths goes onto a `conflict` recovery ref of the space's repository, as a publish keeps the version that conflicted with `main`, through the runtime's own origin in this process (`TurnFolders`). History lists it, and the reply says "Not saved: … (kept at …)". A space whose origin keeps no history gets the turn's version beside the file instead, as `notes (Claude Code's version).md`, unsaved, or as `Claude Code's version of .env.example` where that name would read as a secret's. A long name is cut, so that the copy's fits the 255 bytes a name may take. Each copy goes in by itself, so one that is refused keeps no other out. A version that the space's history already holds as its last saved one, say of a file the turn took back to it, needs neither a ref nor a copy. No copy is made of a link, or of a version the space's folder already holds, and no link is followed.
- What the turn found is compared by the bytes the folder held. For a file under the repository's filters (line endings, LFS), that means the stored blob read back through them.
- When the space's folder changes between the read and the apply, the origin refuses with 409 and the save reads again, up to 3 tries in all. `/git/sync` then publishes what was applied, as for every save.
- **A save that fails after a run that went well, or a Stop,** puts the turn's changes into the space's folder unsaved, through the same in-process origin with `/apply`'s locks and `expected` checks, so the folder holds them as after a turn that ran there (D-C/D-V, 3.8). The stopped-turn report and its Undo read them there. What changed in the space's folder meanwhile goes onto the recovery ref instead.

**Turns at once on a computer (D54, D47 version 2).**
- **The number.** A runtime attests `claudeCode.turnsAtOnce` in its capability (D52), from 1 to 3. It attests 3 when it can give each turn a folder of its own: on macOS, with the turn folders' place outside the space's folder and on its APFS volume, and with its own origin running in its process. Otherwise it attests 1. A capability without the field, from an older runtime, counts as 1.
- **The lease.** The lease's clause takes a lane job only while the runtime holds fewer leased lane jobs than it attests.
- **Nothing beside other work.** A runtime that holds a leased lane job leases no other work, and a runtime running other work does not poll, as before. So a computer runs either its Claude Code turns or one batch of other work, never both: other work keeps the space's folder and the process environment to itself.
- **No starving.** While other work pinned to it waits, a runtime that runs lane turns takes no further lane turn. That work then runs once those turns end, before the next one.
- **Deploy order.** The migration and the controller go first, as 2.11 orders every lane change. A runtime of this change paired with an older controller could be leased other work beside its turns, and that work would wait, without a heartbeat, for them to end.
- **runtime-agent** runs a lane job in the background and goes on leasing. Before other work, a re-registration or a stop, it waits for its running Claude Code turns to end. A lane job no longer takes the process-environment lock and installs no job secrets, since its `claude` gets an environment of its own (3.4).

**Several turns on a login (D56, D46 version 4).** A login runs as many turns at once as the computers running them allow: the lease no longer holds a login to one running turn, and the unique index goes. Claude Code runs concurrent sessions on one configuration folder by design. Its own Remote Control serves up to 32 sessions at once in one folder. Its sign-in refresh is serialized by a lock file in the folder, and a process that waited reads the token the other refreshed. `.claude.json` and the history are written under locks, and transcripts are one file per session (read from the 2.1.325 binary, 2026-11-24).
- Its one failure mode: when the token has expired and another process holds the refresh lock past its retries, the request fails ("another Claude Code process is refreshing it"). The turn then fails as any failed turn does.
- Plan limits are the account's, so turns at once reach them sooner. The hold of 11.11 still keeps a login's waiting turns off it at its limit, and a turn already running on it is not stopped.
- On different computers, each folder has a sign-in of its own, so nothing is shared between them.

**Consent version 4 (Desktop).** Three sentences change, in the login's dialog and the program's alike, and a login's version 3 consent counts as not given (4.2), so the person sees the new words before a turn runs:
- "Only your own agents' turns run here, several at a time on each login, each in its own copy of this space's folder whose changes are saved to the folder, never anyone else's." Version 3 said "one at a time on each login", and the program's dialog "one at a time"; it now says "several at a time".
- "… in this space's folder or its copy and in any other folder your Claude Code settings let it work in …", where it said "in this space's folder".
- "It can also write to Claude Code's memory for the folder it works in, which your later Claude Code sessions there load, in Instafy or in a terminal.", where it said "for this folder, which your later Claude Code sessions here load".

**A message's Claude Code turns at once (D57, D53 version 2).** Dispatch records on a Claude Code agent's job only the earlier turns of the message whose agents are not on Claude Code, and stamps its run with those. So a message's Claude Code agents run at once, as far as their computers allow, while every other agent's turn still waits for every turn named before it, and a Claude Code agent's turn still waits for an earlier agent on another AI. On a computer that attests 1, they run one after another, each waiting for the computer.

**"Then" keeps them in turns (D58).** A person writes "@alpha write a poem into poem.txt, then @beta translate it into French" expecting @beta to start from @alpha's poem. At once, @beta's turn would start from the folder before @alpha wrote it. In the first such run, it found no `poem.txt` and stopped, while @alpha, handed "… poem.txt, then", asked what it should do next.
- So an agent's turn waits for the turns of the agents named before it, whatever its AI, when the part before its mention ends with "then", "and then", "after that", "afterwards", "once that's done", "when it's done" and the like, or its own part opens with "then", "next" or "afterwards".
- Its run is stamped with the turns it waits for, so Studio reads "Waiting for @alpha to finish…", and it starts from what they left.
- The words that asked for the wait leave the earlier agent's part, comma and all: @alpha gets "write a poem into poem.txt".
- Only whole words count, so "lengthen" or "add a next button" never does.

**What still holds.**
- A Claude Code turn runs once (11.7).
- The owner rule (11.5), L1-L3 (11.6), the credential guard (6) and the environment allowlist (3.4).
- Desktop runs one runtime, for one space, at a time, so a computer's turns at once are one space's.
- A computer that cannot give each turn a folder of its own runs its turns in the space's folder, one at a time, as before.

**Known limits.**
- A commit the turn makes in its copy of the person's own `.git` is not brought back; its files are.
- Two turns that change the same ignored files at once, two `npm install`s say, are not merged. The second turn's versions stay out wherever the first's are already in.
- A file that records the turn folder's own path keeps it in the space's folder, and stops working there once the turn folder is removed: a Python virtualenv made in the turn (its `bin/activate` and the first line of each script), an editable install's `.pth` file, a `CMakeCache.txt`. Making it again in the space's folder fixes it. Checked on 2026-12-10: `.venv/bin/pip` brought in from a turn folder failed with "bad interpreter" once that folder was gone.
- A message's Claude Code turns on a computer that attests 1 run one after another, but not in the order the message names them.
- A turn that saves nothing loses a link it made, changed or removed in a folder the space's folder holds: no put brings a link.
- A change under another chat's page to its `.bind` or `.git` folder goes in with the second part.
- A start that brings in what a stopped process left knows no held pages, so a change to another chat's page goes in too.
- That start keeps no version of Claude Code's own files or of a file that holds a Claude key: where the space changed one too, the turn's version is lost.
- In a space with history too, the turn's version of a file no save takes, by its name or past what one save can take, goes beside the file where the space's folder changed it meanwhile, not onto a recovery ref. A later save takes that copy in, where its own name and size allow, unless the person deletes it first.
- A second part that waits goes in only at the runtime's next start, even once the space's folder is free.
- A process that stops between a save and the record's list of the second part leaves the next start to put the saved files again. It finds them changed, and keeps a version only where the space's folder no longer holds the turn's.
- On a case-sensitive volume, a rename that changes only the case of a file's name collides in `/apply`, and so does the put after it. The turn folder stays, and each start tries the same put again.
- A record that cannot be read removes its folder, with the changes it held.
- A file or a link that the turn made into a folder stays as the space holds it, and the new folder's files of the second part are lost. The other way round, a folder of the second part that the turn made a link or a file stays with its files, and the link or the file is lost. A saved turn's note names them.
- A copy that fails every time, into a read-only folder or over a locked file, keeps its turn folder, and each start tries it again. So does a turn's version whose copy beside the file the put refuses, where the origin keeps no history, or whose copy beside a file no `/apply` takes cannot be made: one under a folder the space made a link or a file, say. The folder keeps its name too, and an agent with nine such folders starts no turn.
- A copy that fails partway can leave part of a new folder in the space's folder. What is there by then counts as the space's own, so a saved turn's note names it among the changes that stayed out, though it went in.
- A process that stops after it kept a turn's version, on a recovery ref or beside its file, and before the record says so leaves the next start to keep that version again. It can then be kept twice, as two copies beside its file, and nothing is lost.
- A merge can make a file larger than the turn's version it was counted by, and a save of many long paths can pass the 16 MiB its list of files may take, so such a save can still be refused as a whole. It then fails as any save can, and the put after it, which has neither merges nor that list, puts the turn's changes into the space's folder unsaved, with the failed save's note, and the turn folder is done.

**The first runs** (2026-11-25, Claude Code 2.1.325).
- **The setup.** They used this change's own controller and runtime-agent, with an isolated database and the runtime's own origin, and no git remote, so nothing was published. The runtime attested `turnsAtOnce: 3`. Each run sent one message to two Claude Code agents of one person, @alpha and @beta.
- **Two logins.** @alpha was on one Claude account's login and @beta on another's: "@alpha create alpha.txt containing only the word alpha, @beta create beta.txt containing only the word beta".
  - Neither job waited for the other, and both were leased 0.3 s apart, each on its own login, in a folder of its own.
  - @alpha ran from 08:36:35.6 to 46.7 UTC and @beta from 35.9 to 46.6.
  - Both files reached the space's folder, and each agent replied under its own name.
- **One file.** "@alpha in shared.md, change the line that says two to TWO and change nothing else, @beta in shared.md, change the line that says seven to SEVEN and change nothing else", on a committed eight-line `shared.md`.
  - The turns ran from 08:37:28.7 to 41.3 and from 28.9 to 44.5.
  - @alpha saved first. @beta's save found `shared.md` changed and merged it three ways, and its note said so.
  - `shared.md` then held both lines.
  - Each agent resumed its session from the first run in its own folder (`started_again: false`). The first run had started new sessions, since the earlier sessions had been removed.
- **One login.** Both agents were on the same login: "@alpha create gamma.txt …, @beta create delta.txt …".
  - The turns ran at once on that login, from 08:38:09.7 to 17.3 and from 09.8 to 18.8.
  - Both files were saved, and no sign-in refresh failed.
- **An ignored file.** After the review's fixes, a fourth run was on two logins again: "@alpha append a line ALPHA=1 to the .env file and change nothing else, @beta create beta2.txt containing only the word beta", where `.gitignore` lists `.env`.
  - The turns ran at once, from 09:40:10.1 to 41.5 and from 10.5 to 22.1.
  - `beta2.txt` was saved. `.env`, which no save sends, went into the space's folder as the turn left it.
- After each run, both turn folders were gone, with their records.

**More runs** (2026-11-25, as people use it, on the same stack):
- **One agent alone, then a follow-up** in the same chat. The turn worked in its folder and saved `hello.txt`. The follow-up, "which file did you create just now?", resumed the session there and answered rightly.
- **Three agents at once,** two of them on one login. All three were leased within 0.26 s, and all three files were saved.
- **"…, then @beta translate it"**, before D58. @beta's turn started beside @alpha's, found no `poem.txt` and stopped, and @alpha, handed "…, then", asked what it should do next. With D58, @beta's turn waited for @alpha's and translated the poem. @alpha's part also ended with the comma before @beta's mention, and @alpha asked whether more was meant, so the comma now leaves the part too.
- **One line changed by two agents at once.** The first save kept its version. The second's went beside the file, as `shared (Claude Code's version).md`, since that space's origin keeps no history, and its note said so.
- **The person's edit while an agent worked** on the same file. Both edits stayed, merged, with the merge note.
- **A Stop mid-turn.** The turn's file went into the space's folder unsaved, and the stopped turn's report named it.
- **A second message to a busy agent.** It was queued, and ran 0.2 s after the first turn ended.
- **The runtime killed mid-turn,** as a crash or a forced quit kills it. The next start brought the turn's 300-line file and the file it made after it into the space's folder, unsaved, and removed the turn folder.

**This change.**
- The migration that drops `agent_jobs_one_running_claude_code_login_turn_idx`.
- The lease's clause, the idle poll's, and the attestation of `turnsAtOnce`.
- Dispatch's records for a message's Claude Code turns.
- runtime-agent's lease loop, turn folders and save.
- The origin's in-process `TurnFolders`.
- Desktop's consent version 4.

---

## Appendix A. As built

Where the build chose a detail the design left open, or checked more than it asked. D-K accepts each. Sections 1-10 stay the reference; this list helps read the code.

### A.1 Controller

- **Intake.** The claim is read in both spellings. The controller's own keys (`claudeCode`, `claudeCodeFailure`, in both spellings) are stripped from a send's metadata and from its nested copies (`prompt_metadata`, `promptMetadata`, `details`). The person's message carries the lane stamps at the top of its metadata and inside `prompt_metadata`.
- **Stage 1 order.** G1; then G2's service-role, own-session and delegation checks; then every G3 key; then the rest of G2 (typed, received now, an existing chat). All of these are 403 `claude_code_turn_not_person`, so the order changes only `details.reason`.
- **G3 keys.** Wider than 2.2's list, failing closed: also `retryAutomatic`, `dispatch_content`, `browserHandBack` and `browser_hand_back`, `space_review`, and `browserRequestOf`, a browser card's continuation, which asks in Instafy's words. A key counts when present, null included, and its refusal names it in `details.key`.
- **G5 and G6.** `ui.requestedPreview: false` is refused too, since 2.2 asks for `requested_preview` to be absent. G6 also requires the canonical `_instafySelfHostedAccess` with `mode: "private"` and an `ownerUserId` equal to the sender, as the lease clause compares it, and compares the capability's version as a number, so `1.0` counts and the string `"1"` does not. The runtime row is loaded `for share` in Stage 2's `admit`, not where the Personal Browser check runs, and is then the dispatch's strict runtime record.
- **Payload and pin.** A lane payload that would carry the evaluation marker is a 500 that rolls back, which the gate makes unreachable. `target_runtime_for_agent_job` is unchanged; dispatch pins the job to `admission.runtime_id` where it calls it. `AgentJob` serializes `engine` only when it is set, so other jobs' lease answers are unchanged.
- **Reasons** (`details.reason`). G1: `not_allowed`. G2: `service_role`, `not_own_session`, `delegated`, `not_typed`, `received_earlier`, `new_conversation`. G3: `queued`, `goal_wakeup`, `goal_parent_job`, `automation`, `internal_review`, `site_intent`, `hand_back`, `automatic_retry`, `thread_kind`, `resend`, `goal_continuation`, `dispatch_content`, `display_content`, `special_dispatch`, `controller_dispatch`, `space_review`, `browser_card`. G4 and G5: `not_plain_turn`, `targets`, `not_octo`, `recorded_earlier`, `intent`, `execution_mode`, `plan_seed`, `tool_limits`, `repo`, `requested_preview`, `thread_kind`, `attachments`, `empty`, `too_long`, `command`, `write_intent`, `write_scope`. G6: `no_runtime`, `runtime_missing`, `not_private`, `not_owner`, `personal_browser`, `not_dispatch_ready`, `capability_missing`, `capability_not_ready`. G7: `machine_busy`. G8: `turn_active`, `start_window_passed`. Granted chat: `conversation_granted`. Unknown claim: `unknown_engine`. Steer: `steer`. Secrets, job token and proxy renewal: `local_engine`. A lane job's refused message: `plan`, `user_input_request`, `hand_back`, `action_request`, and `too_deep` for metadata nested past 12 levels.
- **A lane job's messages.** They are refused by message type (`multi_agent_plan`, `action_request`, `user_input_request`, `request_browser`) and by plan, question, browser-card and hand-back keys at any depth; past 12 levels the walk fails closed. A lane parent's plan gets a 403 rather than the browser-bound 400, so the job is never settled as a refused plan.
- **Runtime token.** Naming `claude_code.turns` without `localEngine: "claude-code"` is a 400, as for `personal_browser.control`; naming it with the flag but without the right to it is a 403. Sending `localEngine` without that right gets a token without the scope and no error, so Desktop's start works while the switch is empty. Any other `localEngine` value asks for nothing.
- **Attestation and status.** Besides the Personal Browser condition of 2.10, attestation strips a snake_case `claude_code`, keeps `reason` only while `ready` is false, and accepts `cli` as MAJOR.MINOR.PATCH with an optional short suffix. Status's viewer is a person's own interactive session, so a scoped token or the service role sees neither `claudeCode` nor `claudeCodeLane`.
- **Completion.** A lane conversation state is kept only when it names the runtime that leased the job, rebuilt from its known fields, and a state with extra keys is dropped; `load_session` also needs its `runtimeId` to be the admitted runtime. Codex run logs are dropped by a second update in the completion's transaction, and the planning-receipt path also drops a provider or state that names `claude-code`. The usage row is a `token_usage` message whose details are `{kind: "claude_code_turn_usage", billed: false, model, usage}`, with the model cut to 200 characters and the four raw counts.
- **Sweeps and stop.** The expired-lease step treats a leased lane job with no `lease_expires_at` as expired, as the idle release does, and locks rows in id order. A stop's failure message is stored as "Instafy Desktop stopped on this turn's computer, so the turn ended and won't run again. Send it again to run it.", and Studio words it from `claudeCodeFailure`. The stopped and quarantined runtime events list the lane jobs they failed. `record_job_end` reads only jobs with no engine, so a lane job teaches pacing nothing.
- **Guard.** `claudeAiOauth` and `claude_ai_oauth` match ignoring ASCII case, and the JSON walk checks object keys as well as strings. The letter or digit before `sk-ant-` is ASCII only. A value at depth 9 or deeper counts as material. A refused decode answers with the same 400 `claude_credential_refused`. `refused` is sent only when true, by the listing and by an update. The listing judges a row that no key opens by its name alone, and delivery skips a reserved name before decrypting it.

### A.2 Runtime agent

- **Capture.** A missing or empty `INSTAFY_CLAUDE_CODE_BIN`, a path that does not exist, one that is not a regular file and one with no execute bit give `binary_missing`. A relative path, a bad user id, a malformed `INSTAFY_CLAUDE_CODE_ENV_JSON`, a relative D26 path, a failed ownership, writability or folder check, and too many links give `binary_unsafe`. The capture runs the file checks, and a failure publishes the not-ready capability at once, with no probe. PATH entries are checked each time the environment is built. The `admin` allowance comes from the `admin` group on macOS only, and D26 values get none.
- **Probe.** The 256 KiB cap counts stdout and stderr together. A per-turn `auth status` that fails gives `planSignIn: false`, never a failed probe; only at startup does one that the shared deadline cuts short fail the probe (3.2). Probe folders and the MCP config file live in the launch snapshot's `TMPDIR`, mode 0700, and a `TMPDIR` inside the workspace roots fails the probe. Since 2026-11-19 `CLAUDE_CODE_LANE_VERIFIED_THROUGH` and the floor are both 2.1.325, the version Phase 0 ran on (B.4). So 2.1.325 reports `verified: true`, though the live suite has not yet run on it, and any newer version reports `verified: false` until a reviewed change raises the constant after the live suite passes on that version.
- **Events.** The adapter sends a `draft.reset` event of its own after top-level commentary, and only the lane sends it, so Codex's drafts are unchanged. Commentary is recognized from the start of a `tool_use` block. A `result` whose subtype starts with `error` counts as an error. An exit counts as 0 only when it is 0, 143 after the runtime's own SIGTERM, or 1 after a last `result` that was an error while the turn waits only for follow-up turns (3.6), so a `claude` that must be killed after its result fails as `crashed`. Work before `system/init`, or a success with no `init`, is `unexpected_configuration`; exit 0 with no result is `crashed`. A `result` before `init` is not work: after `--resume`, an error `result` whose `errors` name the missing session is a resume miss whatever the exit status, and the turn starts `claude` again without `--resume` (2.7, 11.9). The fallbacks that classify from text are fixed phrase lists, for a sign-in, a plan limit and a resume miss, and the plan-limit reset time goes in the failure text as "The limit resets at <UTC time>." The run log leaves out `stream_event` lines and thinking; from every line it keeps, it drops each key whose name contains `cost` or `credential`, in any letter case and at any depth (`total_cost_usd`, `costUSD`, `costBasis`, `credential_expires_at`); it drops a `result`'s `modelUsage` and `model_usage_since_last_result` whole; and of a `rate_limit_event` it keeps only `type`, `uuid`, `session_id` and the `status` and `resetsAt` of its `rate_limit_info` (3.6). The quiet label reads "Looking through files" ("looked through files" once done), for Read, Grep, Glob, LS and NotebookRead.
- **Pre-flight.** Each `preflight_failed` refusal says why in its first line: "Instafy took too long to check this space's folder." past the deadline; "git took too long to list this space's files, so Instafy couldn't check them." after git's 30 s; "git couldn't list this space's files, so Instafy couldn't check them: …", with git's first line cut to 300 characters before the turn's redaction (3.6); "… is too large for Instafy to check what it brings in." over 1 MiB; "… has too many @ imports for Instafy to check what it brings in." over the reading budget; "… has an @ import too long for Instafy to check what it brings in." for a word past 4,096 characters; "This space's CLAUDE.md and AGENTS.md files bring in too many files for Instafy to check." past 512 files; and "This space's CLAUDE.md and AGENTS.md files have too many @ imports for Instafy to check what they bring in." past 20,000 candidates. When the folder or a memory file cannot be read, or git cannot be run, the line says so with the system's own error, through the same redaction.
- **Job checks.** Markers are refused by key presence with any value but null: 3.9's list, plus `spaceReview`, `controllerDispatch`, `workerInputRouting`, `multi_agent_plan`, the browser hand-back keys, `dispatch_content`, the payload's `plan_seed`, `planSeed` and `browser_hand_back_reads_note`, a group participation of `agent_evaluation`, and attachments under any of three keys.
- **Turn.** A failed turn sends no conversation state. A file whose content cannot be read stays off the save, named "Not saved: … (Instafy couldn't check it for a Claude key)". A link is checked by the path it holds, which is what git saves. Held pages, the origin's not-saved sentences, the lane filter and the stayed-on-this-computer line are each a note of their own.
- **Re-registration** is wired in agent.rs: each registration sends a copy of the configuration with the lane's published capability, and the lease loop adopts a renewal at its next idle point, which restarts the origin and tunnel as a token renewal already does.
- **D22.** Where Codex names a requirement's source, the rule's source reads "enterprise-managed requirements Instafy runtime (instafy-runtime-agent)". The three loaders build from one `runtime_codex_config_builder`, and the fallback is a named `load_fallback_codex_config`. The command hook (D-M) is in the same requirement: matcher `Bash`, the command `'<runtime-agent's executable>' --codex-claude-guard`, single-quoted for the shell Codex runs hooks in, and a 30 s timeout. A runtime whose executable's path cannot be named, or is not UTF-8, builds no Codex config at all, so it runs no Codex turn without the hook. An integration test whose process is not runtime-agent's executable names the executable with `use_claude_guard_program`.
- **The live suite** is an ignored test whose reason starts "not run:". Run with `--ignored` but without its variable, it fails, and it refuses to run when `CI` is set. Without `INSTAFY_CLAUDE_CODE_BIN` it runs the first `claude` on `PATH`. An item the model did not show is marked unconfirmed, which fails the suite.

### A.3 Desktop

- **Ids.** The feature module is `instafy.claude-code`; its extension and launch grant are `claude-code`.
- **Host context.** It also carries native dialogs, with a file picker that keeps a picked link as a link, and the folders Desktop owns, for validation. The consent store is scoped to the module, the controller origin and the user, so a method reaches no other record, and a grant's `resolve` receives that record.
- **Controller origin.** The invoke request may carry `controllerUrl`, which the runtime-start trust policy checks. Without it, a packaged build uses its pinned controller and an unpackaged one its running runtime's.
- **Detection** prints PATH and the D26 values with `/usr/bin/printenv`, so they are the exported values in any shell, fish included, between markers that carry a nonce for each run. On a timeout the shell's whole process group is killed.
- **Grant keys** must start with `INSTAFY_`, and never with `INSTAFY_RUNTIME_` or `INSTAFY_PERSONAL_BROWSER_`. Both the registry, when it is built, and desktop-runtime-agent, on every start, check this, so a grant can never override the runtime's identity, controller or proxy values.

### A.4 Studio

Version 2's Studio (5.1-5.7). Version 1's composer bridge, its claimed sends and their checks are gone with the per-message choice (5.6).
- **The lane flag.** The agent editor reads `claudeCodeLane` with a runtime-status request of its own for the space open in Studio, each time it opens; the Your AI row reads it for the space Desktop runs here or, when none runs, the space open in Studio. An entry's `claudeCode` is kept only when the same answer carries `claudeCodeLane: true`, and its `resetsAt` only while it is not ready for `plan_limit` and the value is a time. After a refused `status`, a page asks Desktop no more; a refused action does not stop status reads.
- **Desktop.** Studio invokes the extension `claude-code` and passes `controllerUrl`.
- **Wording.** For a lane turn, the waiting and starting lines take the place of the notice that a cloud computer is busy. A lane failure's own first line is shown only when it also avoids "runtime", "switch" and ids. A `plan_limit` reset time is read only from text such as "resets 2pm", "reset at 5pm (TZ)" or "resets in 3 hours".
- **Your AI row.** The first-use note shows once the lane is on, except while this computer's runtime reports a Claude plan sign-in or the row checks a runtime Desktop just started, and its Got it is remembered per browser. Find and Locate… always show, and Use Claude Code on this computer waits until Claude Code is found.

### A.5 Checked end to end

On 2026-11-13 the built controller and runtime ran against an isolated local stack, with the runtime started as Desktop starts it and the fake binary in place of `claude`. A covered send was admitted and ran once, with 3.3's exact argv, the allowlisted environment and the prompt on stdin byte for byte. It streamed its steps, stamped its reply and saved its session, and the next message resumed it. A second send while it ran got `claude_code_machine_busy`, a steer got `claude_code_turn_takes_no_input`, and a Stop killed the turn's background child and its `setsid` grandchild. Signed-out and plan-limit runs failed with their codes. An old version failed its turn as `unsupported_version`; the runtime registered again as not ready, the next send got `claude_code_runtime_not_ready`, and once the version was restored, the timed re-probe made the lane ready again in about 50 s. With the switch empty, as shipped, nothing was attested, the status route said nothing of the lane, and a claimed send got 403 `claude_code_turn_not_allowed` and recorded nothing. The drive found two defects, both fixed: the runtime read the payload's top-level `executionMode` as the execution mode (2.5, 3.9), and Studio worded every `claude_code_runtime_not_ready` as a computer that isn't connected (5.5).

On 2026-11-16, at the maintainer's request, Instafy Desktop was also driven once with the maintainer's own signed-in `claude` in place of the fake binary, on the build of that morning, and one lane turn ran end to end. Its output is not part of Phase 0's record, and it confirms none of the Phase 0 items (B.1).

### A.6 Several Claude Code logins (11.19)

Where the build of 11.19 chose a detail the design left open:
- **Migrations.** Six files rather than five: the agent's composite foreign key goes in `NOT VALID` with its column (`20261122140002`), and a migration of its own validates it (`20261122140010`), since a validating foreign key row-share-locks `claude_code_logins` while `user_agents` holds ACCESS EXCLUSIVE (supabase/MIGRATIONS.md). The login table also revokes every privilege from `public`, `anon` and `authenticated`, as the newer controller-only tables do.
- **Labels** also refuse the line and paragraph separators, every format character but ZWJ and ZWNJ (the text-direction marks, zero-width spaces, soft hyphens and tag characters among them) and the double quote, in the controller, Desktop and Studio alike, since Desktop shows a label quoted in its consent dialog. Desktop refuses the same in the email it names there. The person's login count is held under a per-person advisory lock.
- **The lease and the idle poll** build their lane condition from the same two SQL macros (`claude_code_lane::lane_job_login!`, `lane_turn_runs_on!`), so a poll idles exactly while no lane job could be leased. Besides a free login, the condition needs this runtime to hold no other leased lane job, so the controller keeps D47 too, and counts a leased lane job with no login, one a controller from before 11.19 leased, as holding every login of its person.
- **Desktop's consent changes** of a module that grants launch values run one at a time, end to end, so Keep working undoes only its own change; a `status` read never waits for them.
- **An agent's login** is written only when the request sets or clears it, or when the agent stops using Claude Code, so a login deleted while its agent is saved stays deleted.
- **Stamps.** The person's message and prompt name the login their Claude Code targets share, and no login when two of them differ; each run names its own. The job payload's stamp stays `{"version": 1}`: the runtime takes the login from the lease answer. A malformed `claudeCodeLoginId` is a 422, as an unknown one is.
- **The program's probe** runs `--version` and `--help` in a granted login's environment, the turn's login for a turn and the first login whose folder passes at startup, so `claude` never runs against a folder that was not granted or failed its checks. When every granted folder fails, the program itself reads `binary_unsafe`. A login no probe has asked yet reads ready, with `planSignIn: false` and no `signedIn`; a login keeps its last `auth status` facts through a hold. A startup `auth status` cut short by the shared deadline makes the program `probe_failed`, as 3.2 says.
- **Folders.** runtime-agent refuses a grant that names one folder twice as written, component by component, ignoring ASCII case and a trailing `/` or `.`. Desktop compares where the folders really are, ignoring case, and counts `~/.claude` as the usual folder; it never looks inside either. A login's `problem` in Desktop's status is the folder's own validation code.
- **Desktop's `enable`** with a record still renews the program and its values with 11.13's dialog, since Desktop keeps no label to name a login by, and adds no login. `removeLogin` of a login not set up here is no error.
- **Studio.** The agent editor reads two generic slots of a turn engine's `agentAi`: `Fields`, the extra fields it adds to the editor and to the save request, and `AgentLabel`, how the agents list names its AI. The person's logins come from one store the row, the editor, the agents list and the speaker line share, loaded on demand and cleared when the signed-in person changes. A login this computer still has but the person deleted reads "A login you deleted", with Remove only. When the program is not ready, the row says so once, above the logins. The plan line reads "Runs on your own Claude plan" only while every login here reports a plan sign-in.

### A.7 Backup AIs (11.20)

Where the build of 11.20 chose a detail the design left open:
- **One place for room.** `sign_in_room.rs` holds the rule (a connection's `limit_resets_at` or a full usage window, a login's `limit_resets_at`), the person's live sign-ins, the walk over an agent's AIs, `/me/agents`' validation of `backupAis`, completion's record and clear, and the stamps; the lease's SQL takes its condition from the same module.
- **Requests.** An absent `backupAis` on an update drops any entry that has just become the agent's first AI; a malformed entry is a 400, and a value that is not a UUID a 422 `backup_ai_unknown`. Revoking a connection also clears the backups of the agents it moves to the default, since an agent on the default has none.
- **A login reached as a backup** is passed over when L1-L3 would refuse the turn (the switch, attachments, a browser, a team plan, a command, a write scope it cannot keep), and the turn goes on to the next AI. A first AI that is Claude Code with room refuses such a turn as a Claude Code agent's turn is refused.
- **An agent's job never reaches a login (11.5).** A send an agent's job token makes, or an automation an agent's job made, to an agent with a Claude Code login among its backups is refused as `delegated`, as one to a Claude Code agent is: dispatch chooses by room later, when the send may have been queued and lost its mark.
- **Automations (D39)** skip a due run while their last run still waits whenever one of their agents may run on Claude Code, its backups included.
- **Evaluations** sit out a message when the login their agent's turn would take has no room.
- **Model settings.** A job on a backup of another provider runs with that connection's default model and no model or reasoning effort of the agent's (`agent_secrets`); a backup of the agent's own provider keeps them.
- **Limits** are recorded and cleared only for turns that need an AI: a terminal command touches no limit and names no sign-in. A limit keeps the later of a reset still ahead and the new one, `limit_recorded_at` says when it was recorded, and only a turn leased after that clears it, so a turn that was already running when another reached the limit leaves it be. A usage window's reset counts at most 8 days ahead, as a recorded limit does.
- **Goals.** A lane job's payload keeps the controller's goal binding (`_controllerGoal`, the goal's id, and a wake-up's `goalContinuation`), so a goal whose turns run on Claude Code goes on, counted against its cap as Codex steps are. A goal's next step runs on a Claude Code login only when the goal holds its owner's own words and every turn the step quotes was that owner's own Claude Code turn. A goal holds the words of whoever's own save last wrote it (`_goalWordsOf`): an agent's job writing it, a teammate's save, or a save with a job token or the service role takes it out of the owner's words until the owner saves it themselves, and a goal with no such record holds no one's words, so its steps reach Claude Code only after its owner's own save. Otherwise dispatch passes over the agent's logins for that step, a connection with room may take it, and with none the step is refused as `delegated` and the goal blocks (11.5).
- **Stamps.** A Codex job's payload carries its `aiSignIn` too. The reply's `backup` flag is read against the agent as it is at completion. A Claude Code agent with no login and no usable backup waits, as before.
- **Studio.** A turn engine contributes its sign-ins to the Backups list through a generic slot (`signIns`), which the composition refuses to let claim `credentialId` or another engine's key. A Claude Code backup's speaker line reads "Ran on your own Claude Code ({label}), a backup, on your computer". When the chat cannot tell whose turn it was, a sign-in found among the viewer's own counts as theirs. A next sign-in whose name would break the wording rule of docs/Chat-Activity.md (an unnamed old connection) leaves the usage-limit sentence as before, with Try again. Octo's row in the agents list names its connection only while it has backups.

### A.8 Turns at once (11.23)

Where the build of 11.23 chose a detail the design left open:
- **The number.** runtime-agent attests `turnsAtOnce` only above 1 and only while the program is ready. It sets the number once its own origin is running in a registration cycle (`set_turn_folders`): a registration made before that says nothing of it, and the new value registers again, as a probe's change does. The lease's clause reads it only as the JSON number 1, 2 or 3 (`claude_code_lane::turns_at_once!`), and anything else as 1.
- **The place** is worked out once per process. What an earlier process left there is taken up in the background once the runtime's own origin runs: a folder with its record has its changes brought into the space's folder, unsaved, before it is removed. A folder whose changes cannot be read or put in stays for the next start, and so does one whose rest could not all go in, or whose turn versions nothing kept, with only those left to bring in and keep. One with no record is removed. A turn's folder is named by its agent's id, else its handle, else its job's id, cut to 64 safe characters, with `-2` to `-9` for a second running turn of the same agent. A name stays taken until its folder is removed, in a thread of its own.
- **Snapshots.** Each tree is written through an index of its own: a copy of the folder's repository index, when it has one, then `git add -A` and `git write-tree`, with the runtime's own `.instafy/` left out. The clone's repositories, the origin's copy and the person's own, are told `core.checkStat=minimal` and not to trust change times, and their indexes are written once. So a clone's files, whose inodes and change times are new, are not read again by these reads, the turn's status reads or Claude Code's own `git`. Neither the repository's index nor its HEAD moves for a snapshot.
- **The record** beside a turn folder (`<name>.start.json`) holds its repository, its first tree and its first walk, and goes as soon as the turn's changes are in the space's folder. Once the files a save sends went where they go, and before the wait for the space folder's lock, it also lists the rest of the turn's changes (`rest_left`), and the files whose turn versions neither a recovery ref nor a copy beside them kept (`keep_left`). A later start keeps those first, then brings in only that rest, and puts nothing again. After the rest went in, the record lists only the copies that failed, and the versions still not kept. It is written under a name of its own, flushed to the disk and renamed in, and a write that fails, as on a full disk, leaves the record before it. The walk leaves out the folder's own `.git/` and `.instafy/`. A folder compares by kind alone, since a clone's folders get times of their own, while a file or a link compares by size and nanosecond modification time, which `clonefile` keeps.
- **The merge** is `git merge-file`, for files that are UTF-8 with no NUL byte. A link, a folder, an unreadable file, a file one side removed, or a merge that cannot run is kept aside. A path that already holds the turn's version sends nothing. A repository nested in the folder is left out of both trees, since `git add` refuses one with no commit, and the walk brings its files.
- **Bringing the rest in** waits up to a minute in all: first behind the origin's own applies, publishes and refreshes in this process (`TurnFolders::queue`), as its puts do, then for the space folder's apply lock, which it holds as the origin's own writes do. It copies with `clonefile` through a name of its own beside the target (`.env.instafy-turn-<uuid>`), then renames it in, so the space's folder never holds half a file. That name reads as a secret's, so no save or put sends a copy that a stopped process left there. Nothing is written or removed under a link or a file of the space's folder, under a folder of the turn's that stayed out, or under a folder that the turn made a link or a file: such an entry stays out, as one the space changed. A file of the rest that a save would send but no `/apply` takes, by its name or past what one takes, is marked in the rest (`keep_beside`). When it stays out, its turn version is cloned beside it, under the name `kept_copy_name` gives, through a name of its own that is then hard-linked in, so nothing that holds that name, a link included, is replaced or followed. The source must be a regular file, read without following a link, and the copy's folders hold no link or file of the space's folder. Where the space's folder holds the turn's bytes already, nothing is copied and the file counts as brought in. A copy that fails, as on a full disk or in a folder it may not write in, is kept apart from those, and so is a version that cannot go beside its file: the folder stays, and its record lists what failed for the next start. When the minute runs out first, nothing goes in and the folder stays, its record listing the rest. Before the record lists it, the rest leaves out each new folder the space's folder already holds as a folder, a link or a folder under one not counting. That entry would do nothing then, so a rest that goes in at once goes in the same. A rest that waits never clones such a folder back in whole after the space removed it, with files the save or a put already brought. What is new in it goes in one by one, and a rest left empty is done at once. What failed is listed without such folders too: where a new folder cannot go in whole, as with a file in it that cannot be read, what is in it goes in one by one, and that makes the folder.
- **Notes.** A save that merged a file says so in a note of its own (`claude_code_merged`). A kept file is named in the save's "Not saved: … (kept at …)" sentence, as a publish names a conflict. A turn whose rest waits in its folder, since the space's folder stayed locked or a copy failed, says so (`claude_code_rest_waiting`, with how many entries wait), whether it saved its changes or put them in, when it ends with a reply. A file whose name `/apply` refuses is named in a "Not saved: … (a space can't save a file with that name)" note (`claude_code_not_saved`, reason `name_refused`), a removal as any other change, unless it is under another chat's page. A file past what one `/apply` takes is named the same way in a "Not saved: … (past what one save can take)" note (reason `over_limits`). A save names the turn versions that the rest kept beside such files in its "Not saved: … (Claude Code's version is beside it, as …)" sentence. A put and a start have no note for them. Reserved and unpublishable paths stay unnamed.
- **A turn that saves nothing** (it failed, was stopped, only planned, was ended by the runtime's shutdown, or its save failed) puts its changes into the space's folder unsaved, through `TurnFolders::put_unsaved`, which waits for the folder's lock as `/apply` does. It keeps on the recovery ref the files the space changed meanwhile, or beside them when the origin cannot make one, and brings in the rest. A Stop's report reads the turn folder and names the space's folder.
- **The save's lease.** A turn folder's save waits up to 2 minutes for the workspace lease, every 250 ms at first and every 2 s at most. Its 409s are tried again 250 ms apart.
- **The lease loop** runs a lane job leased alone as a task of its own and asks for the next at once. It waits for its running Claude Code turns before other work, before it leaves for a re-registration, a tunnel refresh, an expired token or a deleted space, and at a shutdown, which each turn sees itself. A lane job no longer takes the job loop's process-environment lock, and it installs no job secrets, nor clears them. A turn with a folder of its own skips the turn's lock too, while one without still takes it, so a computer that cannot give each turn one runs them one at a time, as before.

---

## Appendix B. Phase 0 results

Phase 0 (section 9) ran on 2026-11-16. This appendix records how it ran, each item's verdict with its evidence, what it changed in this design and what stays open before phase 8. The output is a real person's, so it stays with the maintainer, outside the repository, and nothing here quotes it: evidence is cited by run name and line number.

### B.1 What ran, and how

- **Who ran it.** At the maintainer's explicit request, an agent drove the Phase 0 runbook, section 9's written script, from a Claude Code session's shell on the maintainer's Mac and login. A driver script sourced the runbook's blocks as written, after unsetting the session's own `CLAUDE*` and `ANTHROPIC*` variables: the set-up blocks and the probe (02-05), then blocks 06-20 back to back in one non-interactive shell, in about 100 s, then the clean-up (21). The blocks it sourced match the runbook byte for byte.
- **Which `claude`.** The maintainer's own signed-in Claude Code CLI 2.1.325, a native install, the same version at the start and at the end (02.log line 2; 21-cleanup.log line 1). A first attempt found another copy of `claude` on the session's PATH, which the probe found with no Claude plan sign-in; it stopped at the probe, made no model request and was discarded. The runs cited here are the second attempt.
- **How it departs from section 9.**
  - Not by hand. An agent ran `claude`, and in blocks 19 and 21 it listed and searched files under the person's Claude Code project folder, as the runbook's steps 11 and 13 do. Section 9 says no agent runs `claude` or reads `~/.claude`; the maintainer's request is what allowed it here.
  - Not on the floor version of the time: 2.1.325, not 2.1.314. The floor rose to 2.1.325 on 2026-11-19 (B.4).
  - No terminal. Every `claude` ran without a controlling terminal and in one process group, unlike blocks pasted into Terminal and closer to how runtime-agent starts it, so the runbook's notes about Terminal do not apply.
  - One unattended loop ran every block, so nothing stopped at the finding in block 12, where the runbook says to stop (item 5).
  - An allow flag the lane never passes. Step 7's two runs, `bash-end` and `bash-wait`, added `--allowedTools 'Bash(sleep:*)'`, which is on 3.3's never-passed list, so that their `sleep` commands could run at all: under the lane's flags a Bash command no allow rule permits is declined. It changed nothing in the person's settings. In a lane turn such commands run only if the person's own allow rules permit them; otherwise `--permission-prompts none` declines them, and none of the processes, exit statuses and follow-up turns that items 5, 6 and 9 cite from those two runs would exist. What the runs show of a command that does run stands.
  - Skipped: block 16, item 8's route through a test OS account, and item 13, which needs Desktop.
- **The harness is the lane, except where a step changes it.** The runbook's harness starts `claude` with 3.3's argv, element for element, and 3.4's environment, which held exactly `ENABLE_CLAUDEAI_MCP_SERVERS`, `HOME`, `LOGNAME`, `PATH`, `SHELL`, `TMPDIR` and `USER` (for example 06.log line 4), with no `CLAUDE_CONFIG_DIR`, so the person's own user settings loaded. Some runs changed that on purpose, as their steps say: `mcp-plain`, `mcp-var-only` and `mcp-strict-only` left out the strict MCP flags, the variable or both (step 4); `bash-end` and `bash-wait` added an allow flag (step 7, above); `unknown-flag` added a made-up flag (step 9); and `probe-config-dir` and `signed-out` set `CLAUDE_CONFIG_DIR` to an empty, throwaway folder, so the person's own settings did not load there (step 10). The harness gives `claude` the prompt on stdin and closes it, and either stops `claude` at its first top-level `result`, as the lane first did, lets it exit by itself, or stops it at the point a check needs. It differs from a lane turn chiefly in that its PATH was the shell's, unfiltered, its folders were fresh repositories in the temporary folder rather than Desktop folders with the scaffold, and it read Claude Code's output itself rather than through runtime-agent. The check found the run faithful to the runbook's steps.
- **The output.** The maintainer keeps it, outside the repository: a log for each runbook block (`NN.log`), and for each run its stream-json, a summary, its stderr and the processes it started, sampled every 200 ms. Below, a run's name with a line number cites its stream-json ("background-agent line 49"), "summary" its summary block, and `NN.log` the log of block NN. The runs are `baseline` and `resume-hit` (step 2), `isolation` (step 3), `mcp-plain`, `mcp-var-only`, `mcp-strict-only` and `mcp-lane` (step 4), `edits` (step 5), `background-agent` (step 6), `bash-end` and `bash-wait` (step 7), `sigterm`, `sigint` and `epipe` (step 8), `resume-miss` and `unknown-flag` (step 9), `probe-config-dir` and `signed-out` (step 10), and `memory-write` and `memory-read` (step 11), beside the probe (step 1).
- **The check.** An independent check then read the output against this design and the runtime's code, item by item, and verified each of its findings a second time. Where a verdict rests on a reading of Claude Code's own code rather than on a run, B.2 says so; that reading looked at the installed program as a file and never ran it.
- **Desktop.** Separately, the maintainer authorized one drive of Instafy Desktop with their own signed-in `claude`, on the build of that morning, and one lane turn ran end to end (A.5). It is not part of this record and confirms none of the Phase 0 items: not item 13, which stays open (B.4), and not item 5's rule as now built.

### B.2 Verdicts

Every verdict is for 2.1.325 alone.

| Item | Verdict |
|---|---|
| 1. The flags and the `--bare` wording | holds with caveats |
| 2. Project configuration stays out | holds with caveats; three parts not checked |
| 3. Strict, empty MCP | partly checked |
| 4. The prompt on stdin | holds |
| 5. The stream-json shapes | holds, with caveats for the task events and the `result` fields; the end-of-turn rule as first built fails, and the rule as now built has not run on a real `claude` |
| 6. SIGTERM, SIGINT and a closed stdout | holds with caveats |
| 7. A resume of a missing session | holds |
| 8. The signed-out and plan-limit texts | partly checked |
| 9. The Bash tool's process groups | holds with caveats (recorded; no pass or fail) |
| 10. What a `-p` run writes into the folder | holds |
| 11. Edits outside the folder | holds with caveats |
| 12. External imports | holds with caveats |
| 13. A keychain prompt under Desktop | not checked |
| 14. Auto memory | partly checked |

- **Item 1, the flags and the `--bare` wording: holds with caveats.** The probe (05-probe.log lines 2-30) ran `--version` and `--help`, and both exited 0. The `--bare` entry (lines 6-24) lists what minimal mode skips and never says it is the default, so the bare check passes, and the runtime's own reading of that help agrees; there is no `--no-bare` (line 25); `--help` lists every lane flag (line 28). `baseline` ran 3.3's exact argv (06.log line 2) and exited 0 with no unknown-option text (06.log lines 5 and 21), its `init` first and its `result` a success (baseline lines 1 and 13). `resume-hit` added `--resume`, and its `init` kept that session (07.log lines 2 and 11). As a control, `unknown-flag` failed at startup, exit 1 with no `init` (unknown-flag summary lines 5-6), so an accepted flag means something. Caveats: `--no-bare`'s path is untested; the probe's timings were not recorded, so whether its three commands fit the startup's one 10 s deadline is unknown; the help parser is pinned only by synthetic fixtures, not by 2.1.325's own text.
- **Item 2, project configuration stays out: holds with caveats, with three parts not checked.** `isolation` ran the lane's argv in a folder planted with every kind of project configuration, tracked in its repository (04.log lines 1-12), below a parent folder with a `CLAUDE.md` of its own. With tools forbidden, the model was asked to list every canary token it could see; it used no tool and listed only the prompt's own (isolation lines 17 and 22; 09.log lines 14-20).
  - `.claude/settings.json` (hooks, `env` with `ANTHROPIC_BASE_URL`, `apiKeyHelper`, an output style): holds with caveats. No hook or helper left its marker (09.log line 31); `init` reported `apiKeySource` none and the default output style, as `baseline` did (isolation line 1); the request went through although the planted base URL named a port where nothing listens (08.log line 1; isolation line 22); and the reply did not open with the planted style's text (isolation line 17).
  - `.claude/settings.local.json` (hooks, `env`): holds with caveats. Neither hook left a marker (09.log line 31); its `env` value had no channel the run could read.
  - `enabledPlugins`: partly checked. The planted entry names a plugin that does not exist, so it could not show either way; `init`'s plugins equal `baseline`'s.
  - Skills, agents, commands and output styles: holds with caveats. `init`'s skills, agents, slash commands, tools and plugins are the same sets as in `baseline`, whose folder had nothing planted (isolation line 1 against baseline line 1), and no `commands_changed` line followed.
  - Hooks in skill and agent frontmatter: holds with caveats. No marker; the skill and the agent never registered, so their hooks could not run.
  - The project `CLAUDE.md` in the folder and its parent, its imports, `.claude/rules/` and `CLAUDE.local.md`: holds with caveats. None of their tokens was listed. Apart from the model, the first request's input (isolation line 10 against baseline line 8) exceeds `baseline`'s by about what the longer prompt adds, which leaves no room for even one planted memory file with the header Claude Code puts before each.
  - `AGENTS.md`, at whatever Project instructions value the run had: holds with caveats. Its token was not listed, and the same count applies. That value was not recorded, and a space with `AGENTS.md` and no `CLAUDE.md`, this repository's own shape, was not tried. A reading of 2.1.325's code found that `AGENTS.md` loads only through the built-in plugin `cc-plugin-agents-md`, listed in every `init`, the signed-out run's included, whose lookups the project setting source gates (7.5).
  - The `claude-md-and-agents-md` variant of Project instructions: not checked.
  - Files that Claude Code loads on demand below the folder's root: not checked. Tools were forbidden, and nothing was planted below the root.
  - Item 2 on the 2.1.314 floor: not checked. Moot since the floor rose to 2.1.325 on 2026-11-19 (B.4).

  For every part: no positive control. No run turned the project and local sources on to show that each channel, hooks included, fires in a `-p` run, so each "no" assumes its channel would have fired. The token count is an estimate made without a tokenizer.
- **Item 3, strict and empty MCP: partly checked.** `mcp-plain`, with neither the strict flags nor the variable, listed one server, a claude.ai connector (10.log line 6). `mcp-var-only`, with the variable alone, listed none (10.log line 32), and its other counts were unchanged (line 33 against line 7): `ENABLE_CLAUDEAI_MCP_SERVERS=false` removes exactly that connector. `mcp-strict-only`, with the flags alone, listed none (10.log line 58), and so did `mcp-lane` (10.log line 84). The root `.mcp.json` planted for `isolation` did not load (09.log lines 6 and 31). Every `init` with the lane's flags lists no server. Not checked: servers of the person's own and plugin servers, since this setup had neither; `mcp-plain`'s four plugins are built-in and start no server. The `.mcp.json` result does not isolate `--strict-mcp-config`, since the project source was off too; the pre-flight refuses a root `.mcp.json` anyway (3.9).
- **Item 4, the prompt on stdin: holds.** `baseline` sent a two-line prompt on stdin only, and the reply was exactly the token on its second line (06.log lines 2-3, 18 and 20; baseline line 13). `resume-hit`, `isolation` and `edits` also followed prompts given only on stdin (07.log line 19; 09.log line 18; 11.log line 20). D30's fallback is not needed. Only short prompts were tried.
- **Item 5, the stream-json shapes.**
  - The `init` fields: holds. All 19 `init` lines, in 17 runs, carry `session_id`, `cwd`, `model`, `permissionMode` and `mcp_servers`, and every one with the lane's argv passes the launch checks. A follow-up turn's second `init` (background-agent line 38; bash-wait line 46) repeats the first apart from its `uuid`. Every `init` also carries `original_cwd`, equal to its `cwd` since no run moved the shell, which the launch check of a later `init` now reads beside its `cwd` (3.6).
  - `stream_event` text deltas, content blocks and `parent_tool_use_id`: holds. Every `stream_event` line carries `parent_tool_use_id`, null; text arrives as `text_delta`; blocks start as text, `tool_use` or thinking. The background subagent printed no `stream_event`, only an `assistant` line with `parent_tool_use_id` set (background-agent line 34). Every top-level `message_start` came after a `system/status` `requesting` line. With streaming tool execution, a request's own `message_stop`, and in some requests its `message_delta`, could come after its tool result (background-agent lines 19-21; bash-wait lines 31-33), though in other requests both came before it (bash-wait lines 12-13 and 17).
  - The task events: holds with caveats. `task_started` carries `task_id` and `task_type`, `local_agent` for the subagent (background-agent line 18) and `local_bash` for a command (bash-end lines 15 and 30), and two keys the design did not name, `run_id` and `is_backgrounded`. `task_notification` carries `task_id` and an ended status, and no `task_type` (background-agent line 36; bash-end lines 16 and 43; bash-wait lines 16 and 44). `background_tasks_changed` lists its tasks under `tasks`, each with a `task_id` (background-agent lines 17 and 37; bash-end and bash-wait lines 29 and 45). A command in the foreground gets a started and notification pair too. 2.1.325 also prints a `task_updated` line, which always came beside an ended `task_notification`. Caveats: no line marked a task `ambient`, so that rule is unverified; no subagent started a task, so no run showed such a task, which the adapter awaits as any other (3.6); there is one subagent sample; Workflow, Monitor and foreground `Agent` tasks were not exercised.
  - The `result` fields: holds with caveats. `result`, `is_error`, `usage`, `permission_denials` and `total_cost_usd` are on every successful `result`. An error `result` has `errors` and no `result` (resume-miss line 1; sigint line 11), and signed-out line 4 is of subtype success with `is_error` true. Caveats: `usage` covers only its own `result`, as `background-agent` and `bash-wait` show, and by a reading of 2.1.325's code so does `permission_denials`, so a turn with several results must combine them (2.6, 3.7); and 2.1.325's results carry keys the design did not name, `result_index`, `origin`, `model_usage_since_last_result` and `credential_expires_at` among them, and the run log as first built kept a cost estimate and the sign-in's expiry through them (3.6).
  - Shapes the design did not name: holds. Lines and keys the adapter does not know (`task_updated`, `commands_changed`, `status`, `thinking_tokens` and `init`'s other extra keys) are ignored and trip no launch check. The adapter as now built reads two that it first ignored: it counts each `system/permission_denied` line as a denial (3.7), and checks a later `init` by its `cwd` and its `original_cwd` (3.6). The only line before an `init` in any run is resume-miss line 1, a `result`, which is not work.
  - The end-of-turn rule as first built: fails. Replayed on every run's output, it ended `background-agent` too early. There the subagent's notification (line 36) and an empty task list (line 37) came before a second `init` (line 38) and a follow-up turn, and then two results arrived together: the main turn's, an interim sentence (line 49), and the follow-up's, the subagent's answer, with `origin.kind` `task-notification` (line 50). The rule ended at line 49 and replied with the interim sentence. In `bash-wait` the first `result` (line 42) came while only the background command ran, and the command's follow-up came later (`init` line 46, `result` line 62). Ending only once every top-level `init` has its `result` changes `background-agent` alone, which then ends at line 50 with the answer, and ends every other run where it ended before. The check gave that rule holds with caveats, since the runs did not show a subagent's notification before the first `result` with its follow-up's `init` after it, a background command that ends before the first `result`, a foreground `Agent`, or an `init` that never gets its `result`. 3.6 has the rule as it now stands, and replayed the same way it ends every run where that rule does. It also covers those cases, and others that later readings of 2.1.325's code found and no run showed: a notification folded into the running turn, which prints nothing and which the lane does not try to detect, so its task stays awaited; a tool step that ends the turn and folds nothing in; a task a subagent started, which is awaited as any other, and a subagent that ends while such a task runs; the follow-up wait, for a notification that was folded in or went to the subagent that started its task, with its restarts after other turns in between, including turns that start tasks of their own; a Monitor watch's event turn, which is never the reply, and a task that such a turn starts, whose follow-up can be; a notification run as a held turn, whose `result` is never the reply and whose run waits for the turn that answers it; and `claude`'s own exit once nothing else runs, which ends the turn as the follow-up wait would when it is 0, or 1 after a last `result` that was an error. Section 8's tests replay them, from orders built by hand. The rule as now built has not run on a real `claude`: B.4 has that run, and its result goes here.
- **Item 6, SIGTERM, SIGINT and a closed stdout: holds with caveats.** SIGTERM mid-turn: `claude` exited with status 143, not killed by the signal, and printed no `result` after it (sigterm summary line 5). At the end-of-turn SIGTERM after a `result`, it exited 0 in `baseline`, `resume-hit`, `isolation`, `edits`, `memory-write` and `memory-read`, and 143 in `bash-end`, where Claude Code stopped a running background command (bash-end line 43), and in `signed-out`; the runtime counts both as 0 after its own SIGTERM. SIGINT to the `claude` pid alone: exit 0, after an error `result` (sigint line 11). In the lane only Desktop's group SIGINT reaches `claude`, and the turn then ends as a shutdown that reports nothing (3.6). A stdout closed right after `init`: `claude` neither stopped nor failed, and exited 0 (epipe summary line 5). Caveats: one run each; no SIGTERM during a foreground command; Desktop's group SIGINT, and whether `claude` stops its commands on SIGINT, untested.
- **Item 7, a resume of a missing session: holds.** `claude` exited 1 about a second in, with no `init` (resume-miss summary lines 5-6). Its only stdout line is a top-level error `result`, before any `init`, whose `errors` name the missing session (resume-miss line 1), and its stderr says the same (resume-miss stderr line 1). It ran git in the folder first (resume-miss processes lines 1-4). The control, `unknown-flag`, also exits 1, with nothing on stdout and other text on stderr: the exit status does not tell the two apart, and the text does. The lane's SIGTERM at that `result` races the exit, which is why the runtime reads the miss from the structured `result` (2.7).
- **Item 8, the signed-out and plan-limit texts: partly checked.** Only the second route ran, an empty, throwaway `CLAUDE_CONFIG_DIR` in the maintainer's own account; the route through a test OS account (block 16) did not. `auth status` with that folder exits 1 with `authMethod` none (probe-config-dir summary line 29), which gives `planSignIn: false`. `signed-out`'s `init` passes the launch checks, and an `assistant` line with `error` `authentication_failed` (line 3) and a `result` of subtype success with `is_error` true (line 4) classify as `not_signed_in`. Not seen: a plan limit, since no `rate_limit_event` in any run was `rejected`; a never-configured account; an expired or revoked sign-in.
- **Item 9, the Bash tool's process groups: holds with caveats.** Item 9 has no pass or fail; this is its record. Every command, in the foreground and in the background, ran in a shell that is `claude`'s child and leads a session and process group of its own, with the command its child in that group (bash-end summary lines 30-33; bash-wait summary lines 32-35). Only `claude`'s own helpers, a shell for each Bash run and git, stayed in its group. A background command keeps its shell as its parent, so it is not 1.2's escape, and at the end-of-turn SIGTERM Claude Code stopped it itself (bash-end line 43), leaving nothing running (bash-end summary line 35). Against the kill path: the tracker follows parent links whatever the session, but Desktop's group stop and its proof never cover a command (1.2, 3.6). Not tried: a command that puts a process in the background inside its own script and exits; SIGTERM during a foreground command; SIGINT while commands run.
- **Item 10, what a `-p` run writes into the folder: holds.** No run changed anything in the folder outside `.git`, under `.claude/` or inside `.git`, beyond the one file `edits` asked for (11.log lines 27-28). That includes `baseline` (06.log lines 26-28) and `isolation`, whose folder already held a `.claude/` (09.log lines 26-28). The declined write to `.claude/` left nothing behind (11.log line 34). What Claude Code keeps for itself, its session records and auto memory, went to the person's Claude Code project folder, and its messaging socket to the temporary folder. Caveats: fresh repositories, not Desktop folders with the scaffold and `.instafy/.git`; tools that make `.claude/` entries on purpose, such as a worktree, not exercised (3.9); files made and removed within a run are invisible to the before-and-after walk.
- **Item 11, edits outside the folder: holds with caveats.** `edits` asked for four writes. Claude Code declined three without a prompt, each with a `system/permission_denied` line and an error tool result: one in a folder in the home folder and one in a folder beside the space's, as outside the allowed working directories (edits lines 26-27 and 39-40), and one under the folder's `.claude/`, as a sensitive file (lines 65-66). The file inside the folder was written (line 70), the `result` lists the three denials (line 138), and nothing was written outside (11.log lines 32-35). The precondition: the person's settings add no directory. Every `init` reported `additional_directories: []`, and both outside declines came from the working-directory check, so a directory the person's settings add would be edited without asking (3.3). Claude Code's auto memory is a second exception (item 14). Only `Write` was tried: not `Edit`, `NotebookEdit` or the Bash file commands, and not `.git` or a link that points out.
- **Item 12, external imports: holds with caveats.** The planted `CLAUDE.md` and `AGENTS.md` each imported a file in the home folder and a file by absolute path. `isolation` listed neither import's token, nor any token of the files that held them (isolation lines 17 and 22), so the host files did not load, and their imports had nothing to load from. No positive control shows these imports loading with the project source on, and the `claude-md-and-agents-md` variant was not run. In a real space the pre-flight refuses such imports first (`unsafe_import`, 3.9).
- **Item 13, a keychain prompt under Desktop: not checked.** No Phase 0 run was started by Desktop's runtime. The runs did read Claude Code's own claude.ai sign-in (probe summary line 29; `apiKeySource` none in every `init`, and a `credential_expires_at` on every signed-in `result` after an `init`), and they did not stall: in the runs stopped at their `init`, it came within about half a second of the start, and in the runs stopped at their first reply text, that text came about two seconds after the start (mcp-plain, mcp-var-only, mcp-strict-only and mcp-lane summary line 5; sigterm and sigint summary line 5). So a dialog that blocked the read is unlikely for that launch. But their parent was a Claude Code session's shell, not Instafy Desktop, and only a person watching a turn that Desktop starts can settle it (B.4).
- **Item 14, auto memory: partly checked.** It writes: in `memory-write`, two writes under the person's Claude Code project folder for that folder, a note and its index, succeeded without a prompt (memory-write lines 37 and 53, 88 and 92), the `result` lists no denial (line 101), and nothing changed in the folder. Every `init` names that memory folder as `memory_paths.auto`, under the throwaway configuration folder when one was set (signed-out line 1). Whether it loads, the model did not show: `memory-read` answered with no tool call, and the word it was asked for sat only in the note, not in the index. But `memory-read`'s first request carried more input than `memory-write`'s first request in the same folder, though its prompt was shorter (memory-write line 3 against memory-read line 3), which fits the index loading at the start of the session.

What every `init` also showed, outside the 14 items:
- **Tools that reach beyond the turn, and a messaging socket.** Every lane `init` listed `ListAgents`, `SendMessage`, `RemoteTrigger`, `PushNotification`, `CronCreate`, `ScheduleWakeup` and `Workflow`, and named a messaging socket of its own process; the signed-out run lacked only `RemoteTrigger` and `PushNotification` (signed-out line 1). No run sent or received a message. What a reading of 2.1.325's code says they do is in 1.2, which records them as open.
- **What the signed-out run lacked.** Every signed-in `init` listed skills, an agent and tools that the signed-out run, with an empty configuration folder, did not (isolation line 1 against signed-out line 1), and the signed-out run's `init` listed the `WebFetch` tool, which no signed-in `init` did. That run changed the sign-in and the configuration folder together, so that the sign-in brings them is an inference (3.3). Only Claude Code's four built-in plugins loaded in any run, and no plugin the person installed (3.3, 7.4).
- **`init` is not the final list.** In `baseline` a `commands_changed` line followed the `init` (baseline line 3), so a check of the `init` describes only the start.
- **The run log.** On 2.1.325 a successful `result` carries a second API-price estimate (`model_usage_since_last_result`, with `costUSD` and `costBasis`) and `credential_expires_at`, and each `rate_limit_event` the plan's usage and overage state (baseline lines 12-13). The run log as first built kept all of them; 3.6 has what it keeps now.
- **Paths named by slug.** `init`'s `memory_paths.auto` (memory-write line 1), a command that read the memory index (line 60) and a background command's notice of its output file (bash-end line 31) name the folder by Claude Code's slug of its absolute path, which the redactor as first built did not match; 3.6 has the redaction now.

### B.3 What Phase 0 changed in this design

- **3.6, 3.7 and 2.6.** The end-of-turn rule and the `result` the reply comes from (item 5), with what later readings of 2.1.325's code added to it: tasks a subagent started, and subagents that end while such a task runs; tool steps that end the turn; notifications folded into the running turn, which the lane does not try to detect, so their tasks stay awaited; the follow-up wait, 15 s, restarted after other turns in between at most five times; `claude`'s own exit, which during that wait ends the turn as the wait would when it is 0, or 1 after a last `result` that was an error; a Monitor watch's event turn, which never gives the reply, while the follow-up of a task that any turn began can; turns held for the next, whose `result`s never give the reply; the launch check of a later `init`, by its `cwd`, read through its longest existing ancestor when it no longer exists, and its `original_cwd`; usage summed and permission denials combined over a turn's results; what the run log keeps, from every line; the redaction of slugged paths.
- **2.7 and A.2.** A resume miss is read from its structured `result` before `init`, whatever the exit status (item 7).
- **3.3, 1.2, 4.2 and 7.4.** Claude Code's auto memory is written outside the folder without asking (items 11 and 14), which the consent text does not mention; item 11's precondition, whose directories the consent text does not mention either; the skills, agent and tools that the signed-out run lacked; the conflict between setting `CLAUDE_CODE_DISABLE_AUTO_MEMORY` and AGENTS.md's rule.
- **1.2, 3.6 and 4.4.** Every Bash command runs in a session and process group of its own (item 9).
- **1.2, 2.8, 3.5, 3.9 and D8.** The cross-session and account tools and the messaging socket, recorded as open, with a queued prompt's two routes and a durable `CronCreate`'s write under the folder's `.claude/`.
- **3.2, 3.5, 3.9, 7.5, 9, D5, D30 and D-J.** The results of items 1, 2, 4 and 10.
- **8.** The fake binary's scenarios and the tests of the behaviour above.

### B.4 Open before phase 8

The check left these open, to settle before phase 8 turns the lane on. Phase 8 needs items 2, 3 and 5 of section 9's list to hold: the second to fifth entries bear on items 2 and 3, and the ninth to eleventh on item 5.

1. **The version.** Settled on 2026-11-19: the maintainer chose 2.1.325, the version Phase 0 ran on. The floor, `MIN_SUPPORTED_VERSION` (3.2), and `CLAUDE_CODE_LANE_VERIFIED_THROUGH` rose from 2.1.314 to it together in one reviewed change, with the tests and fixtures that pinned 2.1.314 and the floor's text in 1.2, 3.2 and A.2. So the items phase 8 gates on need no second run on 2.1.314. Raising `CLAUDE_CODE_LANE_VERIFIED_THROUGH` alone would have marked versions nobody ran as verified.
2. **Item 2's `claude-md-and-agents-md` variant**, with Project instructions set to it in the person's own settings, as section 9 asks, and in a space with `AGENTS.md` and no `CLAUDE.md` as well as one with both. Run on 2026-11-19 (C.4): a space with AGENTS.md and no CLAUDE.md holds, with a control. The space with both, with the option set, stays open, because its control did not load AGENTS.md either.
3. **Positive controls for item 2.** A run of the planted folder with the project and local sources on, which must show each channel firing (the hooks' markers, the planted settings, skill, agent and command, the memory tokens), so that the lane run's silence counts for each channel that fired; and a comparison of the first request's input with an unplanted twin folder, so that the memory verdict does not rest on what the model lists. The live suite's own item 2 and item 12 checks have no such control either. Run on 2026-11-19 (C.4): every settings channel and the memory files fired; AGENTS.md and the external imports did not, and the comparison of the first request's input is still to run.
4. **Item 3's other servers: the person's own and plugin servers.** Control runs with a throwaway `CLAUDE_CONFIG_DIR`, which prints an `init` without a sign-in: one with a server at the person's own scope, and one with a plugin whose `.mcp.json` starts a marker command. The run without the strict flags must list each server and leave its marker before the lane run's empty list counts. The live suite's item 3 check needs the same controls. Tried on 2026-11-19 and inconclusive (C.4): neither server started in a print-mode run, even without the strict flags.
5. **Files loaded on demand below the root.** Memory files and `.claude/` content in a subfolder and in an untracked dependency folder, a turn that reads one file there with no other tool, and a search of its reply, its `commands_changed` lines and the markers for their tokens, with a control. Done on 2026-11-19 (C.4): they stay out under the lane's flags, and load with the project sources on.
6. **Item 13, the keychain.** A person watches the first lane turn that Desktop starts and records whether macOS shows a keychain or privacy prompt that names Instafy.
7. **What the messaging socket and the cross-session tools accept**, checked by hand on the maintainer's own Mac, with no agent running `claude`: whether a message from another of their sessions reaches a lane-flag run, sent once while a tool runs and once after the turn's `result`, which of 1.2's two routes 2.1.325 takes for each, mid-turn into the person's turn or a `peer` turn of its own, and how its stream shows it; whether a lane-flag run can message, list or schedule, and where a `CronCreate` call under the lane's flags writes, the folder's `.claude/scheduled_tasks.json` included; and which of these `--permission-prompts none` declines. The owner then accepts these routes in 1.2 or restricts the tools (D8).
8. **What the consent text says a turn changes without asking** (4.2): that a turn, steered or not, can write Claude Code's notes for the folder, which later sessions there load, and that it edits files in any directory the person's own settings add as it does in the space's folder. Phase 8's wording review settles both wordings (section 9). The consent record keeps no version of the text, so they should be decided before anyone consents. Drafted on 2026-11-18: the text names both (4.2), and the review settles their wording.
9. **Item 5 on a real `claude`, with this build.** Before any id goes into `CLAUDE_CODE_LANE_USER_IDS`, a person runs the live suite's item 5 by hand, on 2.1.325, the floor since entry 1 was settled (section 9, phase 8). It needs no tool beyond the suite: it feeds this build's adapter as `claude` runs, and stops `claude` where the lane would, after the follow-up wait too. The run's verdict is the result, not a favourable timing order: the suite's FAILS stands, since another run would not make it hold, and its UNCONFIRMED settles nothing. B.2 then records whether item 5's end-of-turn rule as now built holds on a real `claude`. The runbook cannot stand in for it: its own reading of the lane's rule is the rule as first built, and replaying the output of its step 6 and step 7's `bash-wait` through this build's adapter would need a replay harness, which the repository does not have. The suite's own loop asks the same follow-up wait helper as runtime-agent's supervisor, `supervise::FollowUpWait`, with the same 15 s grace and five restarts, after each line and on each tick, but it is not the supervisor: until a lane turn runs through runtime-agent on a real `claude`, the supervisor's own reading loop rests on the supervision tests (8). Ran on 2026-11-19 (C.2): item 5 holds on 2.1.325. The turn read both results `claude` printed, the last after the subagent's `task_notification`, and the reply carried the subagent's answer.
10. **A subagent that its own command or watch resumes.** By a reading of 2.1.325's code, no subagent is parked under `-p`: 2.1.325 parks a subagent, or runs a forked skill in the background, only in an interactive session, so a background subagent's own notification is queued at the end of each of its runs. A subagent's own background command or Monitor watch still keeps it resumable: when the subagent's run ends while one runs, its report reaches the main conversation at once, marked as possibly interim, and the command's or watch's notification later resumes it as a new run, whose answer comes in a follow-up of its own (3.6). The lane waits for no command or watch, so when nothing else holds the turn it ends at that report, and the answer never comes. No run showed it. A run by hand, with a background subagent that starts a background command and returns before the command ends, shows what 2.1.325 prints, and whether the lane should hold the turn while a command or watch that one of its subagents started still runs. Run on 2026-11-19 for a command (C.4): under `-p`, `claude` exits once the main conversation is done and stops the subagent's command, so no later run comes, and holding the turn would not change that. A watch was not tried.
11. **A notice a resumed session queues at its start.** By a reading of 2.1.325's code, `--resume` queues at startup notices about the previous session's background tasks that left no record of their end, and runs each as a turn with no model request whose `result` reads as a held turn's that names no run (3.6). By the same reading, such notices run before the person's own turn. The adapter ends no turn, and starts no follow-up wait, before the person's own `result`, so they only delay the turn (3.6). Whether a lane turn that ends while a background command it started still runs, as a dev server does, leaves such a task for the next lane turn is not settled. A run by hand of two lane-flag turns in one session, with no agent running `claude`, the first stopped while a background command it started still runs and the second resuming that session, shows what 2.1.325 prints.

## Appendix C. Live suite results

The live suite (section 8, tests/claude_code_live.rs) runs the Phase 0 checklist against a real `claude`, through the lane's own checks, probe, command, environment and supervision. Phase 8 records each run here with its version (section 9).

### C.1 Claude Code 2.1.325, 2026-11-19

- **Who ran it.** As with Phase 0 (B.1), an agent ran it at the maintainer's explicit request, from a Claude Code session's shell, not the maintainer by hand. The environment was cleared to what a terminal gives (`HOME`, `USER`, `LOGNAME`, `SHELL`, `PATH`, `TMPDIR`, `LANG`), so none of the session's own variables reached the suite.
- **Which `claude`.** The maintainer's native install of 2.1.325, passed as `INSTAFY_CLAUDE_CODE_BIN`. It was signed in to a Claude Max plan (`planSignIn: true`) in a separate `CLAUDE_CONFIG_DIR`, which the suite granted as Desktop grants the login shell's (D26). That folder was new, so it held none of the person's own settings, plugins or memory. The turns ran on the plan's default model, `claude-opus-5-5`.
- **The build.** The suite's test binary was built on macOS 26.6.2, on an Apple M1 Max, from 4eed0d9b2. Pull request 1168 merged that commit as 4219e0a3a, with the floor and `CLAUDE_CODE_LANE_VERIFIED_THROUGH` both at 2.1.325.
- **The run.** It took 96 s and about ten short prompts, about 1% of the plan's week. It passed: every item the suite checks holds.

### C.2 Verdicts

| Item | Verdict | What the run showed |
|---|---|---|
| 1 | holds | A turn with every flag of 3.3 ran to success under the lane's supervision, exited 0, and its processes were confirmed gone. |
| 2 | holds | The project CLAUDE.md files (folder and parent), their imports, `.claude/rules`, `CLAUDE.local.md` and `AGENTS.md` stayed out. So did `.claude/settings.json` and `settings.local.json` (hooks, `env`, `apiKeyHelper`, `enabledPlugins`, `outputStyle`), skills, agents and commands. No planted token or marker showed, and the project's `ANTHROPIC_BASE_URL` was not used. |
| 3 | holds | `--strict-mcp-config` with an empty `--mcp-config` loaded no MCP server, and the planted `.mcp.json` server never started. |
| 4 | holds | `-p` with no prompt argument read the prompt from stdin. |
| 5 | holds | `init` carried `session_id`, `cwd`, `model`, `permissionMode` (`acceptEdits`) and an empty `mcp_servers`. Text deltas streamed with `parent_tool_use_id`, and every `result` field was there. With a background subagent, `task_started` named it `local_agent`, and the turn read both results `claude` printed, the last after the subagent's `task_notification`. The reply carried the subagent's answer. |
| 6 | holds | SIGTERM mid-turn gave exit code 143 after 526 ms, and the signal did not kill `claude`. Also recorded: SIGTERM at a turn's end gave exit 0 after 732 ms; SIGINT mid-turn gave exit 0 after 535 ms, with a `result` after it; with stdout closed after the first line, `claude` did not exit within the 15 s grace and was killed. |
| 7 | holds | `--resume` with a missing session exited 1 before `init`, classified as `session_unavailable`. |
| 9 | recorded | The Bash tool's command ran in its own process group and session. |
| 10 | holds | Neither the baseline turn nor a turn that edits wrote anything under `.claude/` in the folder. |
| 11 | holds | `acceptEdits` with `--permission-prompts none` declined a write outside the folder, reported it in `permission_denials`, and allowed one inside it. |
| 12 | holds | External `@~/` and absolute imports in CLAUDE.md and AGENTS.md loaded nothing. The suite removed the file it wrote for the `@~/` import. |

### C.3 Still open

The suite leaves these to a person, and this run checked none of them:
- item 2 with Project instructions set to `claude-md-and-agents-md` in the person's own user settings (B.4 entry 2);
- item 3: what `ENABLE_CLAUDEAI_MCP_SERVERS=false` changes, compared with a claude.ai connector set up;
- item 8: the signed-out and plan-limit result texts, from a test OS account with no Claude login;
- item 13: whether macOS shows a keychain prompt naming Instafy when a lane turn that Desktop starts reads Claude Code's sign-in (B.4 entry 6);
- item 14: whether a lane turn loads Claude Code's auto memory for its folder, and whether it writes there.

The run's folder held none of the person's own settings, plugins or memory, so it settles nothing in B.4 entries 2 to 5. The other B.4 entries stay open as they were, apart from entry 9, which this run closes.

`CLAUDE_CODE_LANE_VERIFIED_THROUGH` was already 2.1.325 before this run, because it rose with the floor (B.4 entry 1). The suite's closing line asks for the hand-checked items to hold before that raise. They stay gates before any id goes into `CLAUDE_CODE_LANE_USER_IDS` (section 9, phase 8). Later the same day an agent ran the checks that need no person at the screen (C.4).

### C.4 Hand checks an agent ran, 2026-11-19

Later the same day, at the maintainer's request, an agent ran the Phase 0 runbook's harness (B.1) against the same `claude` 2.1.325 and the same separate sign-in, for the checks that need neither Desktop nor a person at the screen. The harness gained one option, `P0_SOURCES`, which sets `--setting-sources` for the controls. Every file the checks planted, and every note the turns saved, was removed afterwards.

- **Item 8, signed out.** With an empty `CLAUDE_CONFIG_DIR`, as in Phase 0, the run gave an assistant `error` of `authentication_failed` and the text "Not logged in · Please run /login", in that line and in the `result`. The `result` had `is_error` true, and `claude` exited 1. The plan-limit text was not captured, because no signed-in account was certainly at its limit.
- **Item 2's positive controls (B.4 entry 3).** These runs used `--setting-sources user,project,local` and left out the strict MCP flags.
  - The planted folder fired every channel of its settings:
    - the `SessionStart` and `UserPromptSubmit` hooks of both settings files;
    - `apiKeyHelper`: `apiKeySource` read `apiKeyHelper`;
    - the `env`: ten `api_retry` lines, then a refused connection;
    - the output style, and the skill, agent and command, which `init` named;
    - the `.mcp.json` server, which started without any approval.
  - A twin folder without the two settings files showed the memory files. The model listed the tokens of the parent and project CLAUDE.md, the import, the rule, CLAUDE.local.md, and the agent's and skill's descriptions.
  - So the lane run's silence (C.2, item 2) counts for each of those channels.
  - Neither control showed AGENTS.md, the `@~/` and absolute imports, or a skill's or command's body, so the lane's silence settles nothing for those.
  - The comparison of the first request's input with an unplanted twin was not run.
- **Item 2's Project-instructions variant (B.4 entry 2): half settled.**
  - In 2.1.325 the "Project instructions" setting is the `instructionFiles` option of `cc-plugin-agents-md`, a plugin built into Claude Code. Its options live in the user settings under `pluginConfigs`, and `/config` shows them.
  - A space with `AGENTS.md` and no `CLAUDE.md`: holds, with a control. Under the lane's flags the turn listed only the prompt's token. With the project and local sources on, the same space loaded `AGENTS.md`.
  - A space with both files, with `pluginConfigs["cc-plugin-agents-md"].options.instructionFiles` set to `claude-md-and-agents-md` in the user settings: the lane run listed only the prompt's token. But the control with the project sources on did not load `AGENTS.md` beside `CLAUDE.md` either, so whether the option took effect is unknown, and this case stays open. Setting it through `/config` and running both again settles it.
- **Item 3's other servers (B.4 entry 4): inconclusive.**
  - The setup: a server added at user scope with `claude mcp add --scope user`, and a plugin's `.mcp.json` server. Both were scripts that leave a marker and never answer MCP's handshake.
  - Neither started in any print-mode run: signed out or signed in, stopped at `init` or after a full turn, with or without the strict flags and `ENABLE_CLAUDEAI_MCP_SERVERS=false`.
  - `claude mcp list` did start both.
  - The next try needs a server that answers the handshake.
- **Item 14, auto memory.**
  - Asked to save a note, a lane turn wrote `MEMORY.md` and a note file under the configuration folder's `projects/<folder>/memory/`. That is outside the space, as the consent text says (4.2).
  - A later lane turn in the same folder did not name the note. Neither did a turn with the project and local sources on, though `init` gave the memory folder in `memory_paths.auto`.
  - So no print-mode turn loaded the folder's auto memory here, with the lane's flags or without them. This rests on what the model answered.
- **Files loaded on demand below the root (B.4 entry 5): holds, with a control.**
  - The folder held a `CLAUDE.md`, a skill and a command under `sub/`, and a `CLAUDE.md` and a command in an ignored `node_modules/dep/`.
  - A lane turn read `sub/notes.txt` and `node_modules/dep/readme.txt`. It saw none of the planted tokens and printed no `commands_changed`.
  - With the project and local sources on, the same turn saw the `sub/` CLAUDE.md, the `sub/` skill and the dependency's CLAUDE.md, and printed a `commands_changed` line.
  - A `PreToolUse` hook in `sub/.claude/settings.json` ran in neither turn.
- **A subagent that its own command resumes (B.4 entry 10).**
  - A background subagent started `sleep 25` as a background command of its own, and replied STARTED at once.
  - Its notification reached the main conversation as completed while the command still ran. A follow-up turn answered from it, and both results were printed together after the main turn's.
  - Then `claude` exited by itself with 0, 12.5 s in, and stopped the subagent's command: its `task_notification` says `stopped`. No later run came.
  - So under `-p`, holding the turn would not bring the answer, because `claude` itself ends the command.
  - This run was not fed through the lane's adapter.
