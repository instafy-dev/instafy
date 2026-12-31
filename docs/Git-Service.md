# Git Service (Git-canonical workspaces)

## What it is
**Git-canonical** means space files are **durably stored as bare git repos** in an Instafy git service. Everything else (runtimes, origins, checkouts) can evaporate and be rebuilt from git.

This is **not GitHub**: we host the git servers and expose standard git remotes so any git client can `clone/push/fetch`.

## What runs (names)
- **Runtime Controller**: auth + scopes; issues access tokens; tracks repo metadata (which shard holds which space repo).
- **Git Edge** (`git-edge`): stateless HTTPS front door for git traffic (auth + routing).
- **Git Shards** (`git-shard-*`): stateful nodes that store bare repos on attached volumes and serve git protocol.
- **Workspace Gateway** (Origin HTTP API, `origin-http-server` with `ORIGIN_MULTI_TENANT=1`): serves every hosted space's `/entries`, `/files`, `/raw`, `POST /apply` and history routes straight from its canonical repository. Reads come from git objects in a disposable bare mirror, and each write is one commit pushed to `main`. It keeps no working copy; see [Hosted workspace gateway](#hosted-workspace-gateway).
- **Runtime Agents**: compute that runs Codex/tools; uses local checkout(s) and pushes branches/commits back to the git service.

## Where files live at rest
- **At rest**: `git-shard` volume(s) store bare repos, e.g. `/var/lib/instafy-git/repos/<project_id>.git`.
- **Not at rest**: the workspace gateway's mirror cache (`<workspace root>/.git-cache/`; deleting any of it only costs a fetch) and runtime checkouts (working copies on ephemeral disk).
- **Backups**: shard volume snapshots plus periodic encrypted copies to independent durable
  storage. Replication is a later upgrade.

Hosted runtimes are git-canonical only when the remote reaches them. The controller needs
`GIT_REMOTE_BASE_URL`; it then adds `ORIGIN_GIT_REMOTE_URL=<base>/<project_id>.git` to each
runtime's launch metadata. The provider's Compose file must forward `ORIGIN_GIT_REMOTE_URL` into
the runtime container, as `docker/docker-compose.runtime.provider.yml` does. If either is
missing, the runtime's origin has no remote: files are written only to the node's disk, each save
after a turn is recorded as failed ("git remote is not configured for this project"), and the
files are lost when the node is replaced. See [Hosted Runtime Machines](Runtime-Machines.md#workspace-durability).

## Creating the first commit

With `GIT_AUTO_INIT` enabled, a shard builds a new repository in a private directory and
publishes it only after the initial commit, branch and HEAD succeed. An overlapping first
request for that repository can wait up to two seconds. Retry a failed request. The shard
never replaces an existing repository, including an intentionally empty one. Deletion while
another writer owns the creation lock returns an error without a deletion acknowledgement.
The lock coordinates creation and deletion only. It does not drain requests or fence Git
processes that already started.

By default the shard uses `GIT_REPO_ROOT/.instafy-seed-work` for temporary directories and
locks. If backups require a strict list of entries, set `GIT_SEED_ROOT` **before startup**
to an absolute sibling directory on the same filesystem, outside `GIT_REPO_ROOT`. Its parent
must already exist. The shard creates the final directory if absent. Use a real directory
owned by the shard user with mode `0700` on Unix. Keep both roots under trusted control.
The filesystem must support advisory file locks and atomic directory moves that refuse to
replace existing entries. Unsupported publication fails the request.

All shard processes for a volume must share the same lock directory. Stop writers before
upgrading, changing the directory or rolling back. Check for any earlier in-root staging
directory before relying on a strict backup. Changing the setting leaves old files in place.
Budget one empty lock file per repository name, including deleted projects. A crash can also
leave unpublished scratch directories. Inspect them only with writers stopped and never
promote them to repositories. Monitor free space and inodes.

## What code a “git node” runs
We implement git transport as **Git Smart HTTP** by wrapping git’s own backend (see `packages/git-service`):

- `git-shard` runs an HTTP server (Rust `axum`/`hyper` is fine) and, for each request under `/<repo>.git/...`, executes `git http-backend` with the correct CGI env:
  - `GIT_PROJECT_ROOT=/var/lib/instafy-git/repos`
  - `PATH_INFO=/.../<repo>.git/git-upload-pack` (or `git-receive-pack`)
  - `REQUEST_METHOD`, `QUERY_STRING`, `CONTENT_TYPE`, `CONTENT_LENGTH`, `REMOTE_USER` (optional)
  - streams request body → stdin, streams stdout → HTTP response
- `git-shard` also owns **server-side policy** (see [Repository policy](#repository-policy)):
  - `main` is **fast-forward only** (reject non-FF / force pushes)
  - blob/path limits (deny common churn like `node_modules/`, cap per-blob size)
  - object checks on every push, a push size bound, and a reserved salvage ref namespace
  - optional `git.push.received` webhook emission (`GIT_EVENTS_WEBHOOK_URL`)

This avoids re-implementing git protocol and keeps correctness high.

### Repository policy
At startup `git-shard` writes an `update` and a `post-receive` hook to
`<GIT_REPO_ROOT>/.instafy-hooks/`. It writes each to a temporary file and renames it into place, so
a push never runs a partial script. Every request then runs `git http-backend` with command-scope
configuration (`GIT_CONFIG_COUNT`, git 2.31 or later), which outranks every config file:

- `core.hooksPath` points at the shared hooks directory. A repository's own `hooks/` directory or
  `core.hooksPath` setting is never used, so hooks that older shards wrote into each repository
  are inert.
- `http.receivepack=true` enables pushes without writing repository config.
- `receive.fsckObjects=true` and `transfer.fsckObjects=true` check every received object. A
  malformed object, a tree entry named `..` or `.git` (including case and filesystem aliases), or
  an unsafe `.gitmodules` refuses the whole push before any ref moves, and none of its objects
  are kept.
- `receive.maxInputSize` bounds the pack a single push may send (`GIT_MAX_PUSH_BYTES`).

Requests never write hook files, change repository config or run `git config`. Before it serves,
the shard checks that the hooks can execute and that its `git` applies the command-scope
configuration; it refuses to start otherwise, because git would silently accept every push
unchecked (for example on a `noexec` repo root, or with git older than 2.31). The built-in deny list
is `REPO_POLICY_DENY_PATTERNS` in `packages/git-service/src/policy.rs`. The hook is rendered from
it, and other packages can import the same list instead of copying it. The hook also refuses
deleting a denied path (except from a working slot, below), so the list holds build output and
caches, not file patterns such as secrets.

The hook checks every pushed ref:

- **Letter case.** On a case-insensitive filesystem (macOS, or a bind mount of one)
  `refs/heads/MAIN` and `refs/heads/main` are the same file, so protected names are compared in
  lower case. In a repository git marked `core.ignorecase` when it created it, ref names must also
  be ASCII, because some other letters fold onto ASCII ones there.
- **Salvage refs** (`refs/instafy/salvage` and everything under it, in any letter case) are
  reserved: no push may create, move or delete one. This check and the ASCII rule run before
  `GIT_POLICY_DISABLED`.
- **A rolling save's push.** The controller mints a running write job's rolling save a token
  with `git.persist` instead of `git.write`. Git Edge accepts it for the requests of a push and
  marks the push for the shard with `x-instafy-git-push-scope` (a client's own copy of that
  header never passes the edge). The hook then lets that push create recovery refs and replace
  or delete a working slot, and refuses every other ref update (`a rolling save may not change
  '<ref>'`): no branch, `main`, tag or other ref, and no delete of any other recovery ref, whatever
  old value the request names. This check also runs before `GIT_POLICY_DISABLED`.
  Before the origin has confirmed a save, the runtime goes straight to the
  usual grant request and locked save. It skips the preliminary scan because
  there is no previous fingerprint to compare. Subsequent saves check for
  changes as before. Stop checks still read the working folder.
- **Recovery refs** are named after the work they hold, so a push may create or delete one but
  never move it (`is a recovery ref; it may be created or deleted, not moved`). The one exception
  is a working folder's rolling save, `refs/instafy/recovery/<working-set id>/working`, which
  every save replaces under a lease on the tip it last confirmed. This check also runs before
  `GIT_POLICY_DISABLED`.
- **`main`** is fast-forward only and cannot be deleted. A name that differs from it only in letter
  case is refused.
- **Replace refs** (`refs/replace/*`, in any letter case) may be deleted but not created or moved:
  git would read the replacement wherever the replaced commit is named. The hook's own git
  commands run with `GIT_NO_REPLACE_OBJECTS=1`, so one the repository already holds cannot make a
  rewrite of `main` look like a fast-forward or hide a path from the checks below.
- **`refs/instafy/`** holds only recovery refs, `refs/instafy/recovery/<origin id>/<name>` with a
  lower-case UUID and a name of `[0-9A-Za-z._-]`. A push may create or move nothing else there, so
  a stray ref such as `refs/instafy/recovery` cannot block them.
- **Other refs**, recovery refs included, may be deleted by any client allowed to push
  (`git.write`). Deleting a working slot, `refs/instafy/recovery/<working-set id>/working`,
  directly with git (for example a mirror or prune push of `refs/instafy/*`) counts as a dismissal
  for the folder that is still running: like a person's Remove, its paths are not saved again
  until they change.
- **Every ref points to a commit**, directly or through an annotated tag.
- **Paths and sizes** are checked on the net change between the new tip and what the repository
  already accepted: the ref's old value, else the current `main`, else the empty tree. That covers
  everything a merge or several new commits bring in, but earlier commits are not walked one by
  one: a path or blob that one new commit adds and a later one removes is not checked. Paths are
  read in raw form, so unusual file names are checked exactly as stored. A working slot is checked
  against the slot commit's own parent instead, when that parent is on `main`: what the slot shares
  with it is already canonical history. So a path denied since the slot's old tip was accepted
  (for example by a new `GIT_DENY_PATHS`) is refused when the slot keeps its own version, even if
  this save did not change it, and accepted when the slot goes back to the parent's version, which
  is what a save refused for that path does. A slot whose parent is not on `main` is checked
  against both. A working slot may also delete a denied path: a slot is never published. A
  refused push names every path it refuses, one line each (`blocked path '<path>'`, `file too
  large '<path>'`, `blocked non-blob object for '<path>'`), so a client can leave them all out at
  once; a client that reads only the first line still sees the one an older hook printed.

Knobs:
- `GIT_MAX_BLOB_BYTES` (default `20971520` = 20 MiB): reject large blobs (helps avoid accidental binary/caches as canonical)
- `GIT_DENY_PATHS` (optional, comma-separated glob patterns): additional blocked paths (e.g. `*/vendor/*,*.zip`)
- `GIT_MAX_PUSH_BYTES` (default `1073741824` = 1 GiB; blank means the default): largest pack one
  push may send. A non-blank value other than a positive whole number of bytes stops the shard
  from starting.
- `GIT_POLICY_DISABLED=1`: disable the hook's checks except the salvage ref rule, the rolling save rule, the recovery-ref rule (create or delete, never move, except a working slot) and the ASCII ref-name rule (local-only debugging; unsafe). Object checks and the push size bound stay on.

Upgrades: deploy shards before Git Edge and the controller. Once a shard runs this policy, do not
roll it back to an older shard image: older shards rewrite per-repository hooks on each request
and run without object checks or salvage ref protection. The same order keeps a rolling save's
token narrow: a controller that mints `git.persist` in front of an older Git Edge gets its pushes
refused (the older edge knows only `git.write`), and an older shard behind a newer edge would
ignore the edge's mark and let that token push as `git.write`.

Behaviour that changed with the shared policy: a ref must point to a commit (or an annotated tag
of one), malformed objects that older git versions wrote are refused by the object checks, a push
may send at most `GIT_MAX_PUSH_BYTES`, refs under `refs/instafy/` other than recovery refs
cannot be created, a recovery ref other than a working slot cannot be moved, and a replace ref
cannot be created or moved.

### Push event hooks
`git-shard` can emit best-effort JSON webhooks after successful `git-receive-pack` requests:
- `GIT_EVENTS_WEBHOOK_URL` (optional): destination URL.
- `GIT_EVENTS_WEBHOOK_TOKEN` (optional): bearer token for the destination.
- `GIT_EVENTS_WEBHOOK_TIMEOUT_MS` (default `3000`): request timeout per event.

Payload schema is `instafy.git-service.event.v1` with `kind=git.push.received`, repo name, optional `projectId`, `defaultBranch`, and the pushed ref updates. Controller can consume these via `/git/hooks/events` and fan out `workspace.commit` SSE events so Studio refreshes quickly after external pushes.

When push events are on, the shard names a fresh report file for each push under
`<GIT_REPO_ROOT>/.instafy-push-reports/` in the hook environment. The shared `post-receive` hook
appends the refs that push updated, and the shard builds the event once `git receive-pack` has
exited. An event lists the push's own updates to
branches and tags, so pushes that overlap in time never show up in each other's events. Each
update carries `refName`, `oldRev` (absent for a created ref), `newRev` (absent for a deleted ref)
and `deleted`. A refused push updates no ref and sends no event.

On a default-branch update, the controller sends a `workspace.commit` notification
for the project's hosted origin. Readers receive the source, project ID, origin
ID and new revision. The repository name and other ref updates stay in the
webhook. The normal project and hosted origin checks apply to the event stream.
Clients still use their authorized workspace reader to fetch changed content.

## Load balancing + sharding (how it actually scales)
### Load balancing
- Put **Git Edge** behind a normal L7 load balancer (`<git-host>` → many `git-edge`).
- `git-edge` is **stateless**, so any LB strategy works (round-robin is fine).
- `git-edge` routes each request to the correct shard using only the URL path (no stickiness required).
- `git-edge` stops on SIGTERM (what `docker stop` sends) or SIGINT: it stops taking connections,
  lets the requests it is proxying finish for up to eight seconds, under Docker's default
  ten-second stop timeout, and exits with status 0. Restart instances one at a time so the others
  take new requests. Status 0 alone cannot distinguish the eight-second cutoff from a clean drain.

### Pausing new Git grants

Apply the [Git grant migration](../supabase/migrations/20261216125230_git_grant_maintenance.sql)
before upgrading controllers. Each authorized Git token request now makes one additional
read on the primary database after signing and before returning the token. All issuers must
run this version, share that primary and resolve the same table in their search path.
The controller database role needs read access under row-level security. Verify Git Edge
authentication is enabled. During a hold, the controller returns HTTP 503 for
new read, write, persist and service delete grants. A missing row, failed read or standby
also prevents issuance. Existing grants remain valid. Health checks that request new Git
grants will fail during the hold.

For a full outage, first block new work, finish pending runtime saves and verify their refs.
Keep other producers stopped independently through verification. Generate and retain a
fresh UUID for this operation. Never reuse a previous ID. As database owner on the primary,
bind `$1` to the UUID and acquire the hold in a single committed statement.

```sql
update public.git_grant_maintenance set hold_id = $1
where singleton and hold_id is null returning hold_id;
```

Require exactly one result and confirm the same ID in a fresh read after commit. If the
result is uncertain, stop and reconcile ownership. A hold survives restarts without a timeout.
Confirm that an otherwise authorized request on every issuer returns HTTP 503 with
`Git access is paused`. From confirmation, wait at least **3,606 seconds plus the maximum issuer-to-validator clock
skew** for previous grants to expire. This covers the 3,600-second limit, five seconds of
validator leeway and the inclusive final second. A delayed response still carries its
original expiry. Separately check all in-flight operations, shard writes and edge quiet time.
Recheck ownership before each stop and cutover. Restart verification after any change of
primary, issuer set or hold.

When the service is ready for authenticated verification, release only the hold acquired by
this operation. Bind `$1` to the retained UUID. Require one updated row and confirm the
release on the primary.

```sql
update public.git_grant_maintenance set hold_id = null
where singleton and hold_id = $1 returning singleton;
```

With ordinary producers still stopped, verify reads, a test push, a fresh clone and expected
refs before reopening access. A later stop requires a new hold and a new expiry interval.

### Planned Git edge maintenance

Test a **local image** before putting it into service. Run
`node scripts/check-git-edge-image.mjs IMAGE` on a Docker host that can run its architecture.
The check starts a disposable, unprivileged container without external networking. It checks
health, sends a rejected request, waits, checks health again and stops that container with
SIGUSR1. It requires the quiet interval and a successful drain on standard error before it
returns the tested local image ID. It removes the test container on exit. The test uses
`/bin/bash` in the image for loopback HTTP. It never signals a serving container.

On Unix, send SIGUSR1 to close the listener and let admitted HTTP requests finish without
the ordinary eight-second cutoff. For a container that runs this version of `git-edge` directly
as PID 1, use `docker stop --signal SIGUSR1 --timeout -1 <container-id>`. Confirm image support
before sending the signal. Remove the instance from traffic first. With one edge, expect an
outage until it or a replacement is healthy. A Git operation can span multiple HTTP requests.

The server writes the exact line `git-edge maintenance drain complete` to standard error only
after its HTTP connections have finished, even when logging is disabled. Require the new line
from the same process, a successful exit and a stopped container. A disconnected client may
have ended a transfer early. Verify the affected Git refs and data separately.

Immediately before that acknowledgement, the edge reports
`git-edge maintenance quiet-seconds=N` on standard error. This counts whole seconds on a
monotonic clock from the start of serving or the end of the last proxy request, whichever
came later, until the process observed SIGUSR1. Rejected requests reset the interval.
Health probes leave it unchanged. An active request or a request handled during shutdown
reports zero, even after a long drain. The interval describes only this process. A Git
client can pause between requests and a shard can still be working.

A stalled transfer can keep maintenance pending indefinitely. If observation times out,
recheck the same process before acting. A subsequent SIGTERM or SIGINT requests an ordinary
bounded stop and suppresses the maintenance acknowledgement. Never treat a missing
acknowledgement as permission to discard the host. To restore a stopped, unchanged container,
start that same container and verify health and an authenticated Git read before routing traffic.

### Sharding
- Each repo belongs to exactly one primary shard: `{project_id → shard_id}`.
- Recommended: controller-owned shard mapping (cached in `git-edge`) so we can add/move shards without changing a hash ring.
  - `git-edge` can call `GET /projects/:project_id/git/shard` (service-auth) to resolve a repo’s shard URL.
  - Fallback mode: deterministic hash of the repo name (`fnv1a % shard_count`) when controller routing is disabled.
- Shards are **not** behind a single random LB for writes; routing must be deterministic per repo.
- Adding capacity: add new shards and assign new repos there; moving repos is an explicit operation (copy bare repo + swap mapping).

## FS API vs git transport
Browsers should not speak git for normal editing. The “phone UI” flow is:
- `Studio → Controller (auth/token) → origin (/entries,/files,/raw,/apply and the history routes)`,
  where the origin is the Workspace Gateway for a cloud space and the Desktop origin for a
  Desktop space. The gateway also stands in for a Desktop the controller can't contact (see
  [Where the controller contacts a person's own machine](Self-Hosted-Runtime-Security.md#where-the-controller-contacts-a-persons-own-machine)).
- On the Workspace Gateway each `POST /apply` is one commit on canonical `main`; there is no
  separate sync step (see [Hosted workspace gateway](#hosted-workspace-gateway)).
- On a workspace runtime or Desktop origin, `POST /apply` writes files into the checkout, and persisting them to the canonical remote is an explicit sync step via `POST /git/sync` so agents can choose commit boundaries/messages and handle conflicts intentionally.
  An apply receipt can carry a timestamp while the checkout is waiting for sync. Studio’s versioned file tree
  skips that receipt and refreshes at the saved commit. A notification without a revision still triggers
  a fresh root listing.
- A fresh checkout starts its local branch at the configured remote tip when available.
  The origin fetches remote refs explicitly and skips writing upstream settings that
  the protected Git configuration would immediately discard.
- When reusing a checkout, the origin checks the local remote URL after reducing the Git
  configuration to trusted settings. It skips rewriting a single exact match and repairs a
  missing or stale URL before fetching. The fetch still runs on every refresh. If the selected
  branch already matches the fetched tip, or has commits of its own, it skips the move and its
  safety scans. This preserves local edits and the previous move's recovery point in `ORIG_HEAD`.
  When only the remote branch has advanced, the origin keeps the tracked and ignored file checks
  and moves the checkout as [The index of a checkout](#the-index-of-a-checkout) describes.
- Before a turn, an existing checkout fetches branch tips and recovery refs together
  under the workspace locks. The fetch still follows tags and updates `FETCH_HEAD`,
  which can now include recovery refs. Each turn gets a fresh view. A new checkout
  still initializes first, then refreshes recovery refs. If the combined fetch fails,
  the origin tries the ordinary checkout fetch and retries recovery when that succeeds.
- Every git command an origin runs against the remote (fetch, push, ls-remote) is bounded. On a workspace runtime or Desktop origin it runs while the space's apply lock is held. Each command carries curl's low-speed check: a transfer that stays under 1000 bytes/s for 300 seconds fails with `Operation too slow`. This covers a remote that accepts the connection and never answers, one that sends headers and then goes quiet, and one that stops mid-transfer. One 300 second window applies to every command because the longest quiet phase of a healthy exchange is a push waiting for the remote, which replies only after its update hook has checked every changed path; that takes longer for large commits. The speed check does not run while curl is still connecting; an unanswered connect ends at curl's default 300 second connect timeout, sooner where the OS stops retrying. A remote that stops responding fails the current command after one window (about five minutes) instead of holding the lock indefinitely, and the sync returns that error. The bound is on silence, not on total duration: a remote that keeps sending faster than 1000 bytes/s, or that goes quiet for less than 300 seconds at a time, is not cut off. A failed background refresh releases the lock and keeps the existing checkout until the next sync. The Workspace Gateway's git commands carry the same speed check; it also stops a fetch of `main` after five minutes, and a read waits on one for at most ten seconds. A read of a recovery ref, a restore's fetch and removal of one, a dismissal and the `GET /git/recovery` list instead run their git commands for those refs against canonical inside the request, for at most 60 seconds.

Native environments can choose:
- **FS API** (same as Studio): `/apply` alone on the Workspace Gateway, or `/apply` (write) + `/git/sync` (commit/push) on a workspace runtime or Desktop origin, or
- **git client** directly (`clone/commit/push`), as long as `main` protections/hook policies are enforced.

### Saving files in Studio
Studio picks how the Files editor saves from the space's default origin (the controller's
`GET /projects/:id/origin`), probing `GET /git/status?limit=1` for a hosted origin:
- **Stateful origin** (no `stateless: true` in the status, or unknown): Save draft and Save version,
  exactly as before. That is an older gateway image, and a cloud machine's own origin, which is
  every cloud space's default origin on a controller without the Workspace Gateway
  (`HOSTED_ORIGIN_ENDPOINT` unset, as with `GIT_CANONICAL=0`). The gateway built from this
  repository always answers `stateless: true`.
- **Stateless gateway** (`stateless: true`) and **Desktop origins**: one Save (Cmd/Ctrl+S, also
  Shift+Cmd/Ctrl+S). Each save is one `/apply` manifest pinned to the origin the file was read
  from, and checked the way that origin checks it, even after the default origin changed (the
  Desktop app went offline or came online). On the stateless gateway it carries `baseRev` (the
  `X-Instafy-Rev` of the read) and `expected` (the read's blob id) and commits on apply; on a
  Desktop origin it carries `expected` when the blob id is known and is published with
  `/git/sync {paths}`. If the file changed in the space meanwhile, the save answers 409 and the
  edits stay in the editor with a card that offers Merge or Reload. An edit read before such a
  change of origin or mode is checked once against the space's text when the file is opened: the
  same base text needs nothing, a different one raises the card. A new file stays in the browser
  until its first Save (which creates it on the default origin), and a new folder is one commit
  of its `.instafy.keep` placeholder, which the first save into the folder removes. Commit events
  reload the explorer at the event's commit; the editor's own saves, deletes and new folders are
  not reloaded, even when their event arrives before the save's response, and every open Files
  panel (the Files tab, the explorer drawer, a chat file surface) shows them at once. A save that
  is still running when its panel closes, the user switches spaces or leaves Studio is still
  recorded on the file, also when the user comes back before it finishes, so the next save builds
  on it. A save that fails once the user is in another space or has left Studio shows no message:
  the file keeps its unsaved edits, and when the file changed in the space its card waits in that
  space's chat. A file read again after a save shows what the space holds then, even when that is
  the text the save started from. Unsaved edits warn when leaving Studio;
  inside the Desktop app they do not block closing the window or quitting, because they stay on
  this device.

If a Git write returns a success status but the response is cut off or unreadable,
Studio cannot confirm which changes reached the space. Check the files and History
before trying again. Studio does not repeat the write automatically. If a Desktop
save already wrote the file locally, the editor keeps the edit pending until the
save can be confirmed.

### Embedded repositories and protected checkpoints

A model turn may edit a repository nested inside the canonical workspace. The model-facing job token must not mint origin write tokens or run `instafy git sync`. After the turn, the trusted runtime hands changed path descriptors to the protected checkpoint. The origin temporarily excludes nested `.git` metadata while staging those paths, restores it on every success/error path, then commits and pushes through the normal canonical credentials. It stages a path inside a nested repository even when nothing of that repository was saved before, though `git status` lists only the repository's folder until then.

Which paths the checkpoint receives:

- **The files the model reported** in its final output. This is the normal source.
  - Nothing is written, renamed or saved through a link. A path below a link in the folder names a file in the link's target, elsewhere on the machine: the runtime writes none of the reply's text there, leaves the path out of the turn's receipts (a deletion there deletes nothing, and is listed only where nothing is found at the path), and the save reads no file through a link. A link at the path itself gives way to the reply's file, which takes neither the target's text nor its permissions, as the origin replaces a link it saves over; a link the turn's tools used, or whose file holds the reply's text, stays (below). The text for a path at or below a link is carried out last, after the rest of the reply: one that deletes the link `docs` and gives a text for `docs/guide.md` gets a real file there. A reply that gives a text for a file the runtime leaves alone (below), which no tool has written and no other file of the reply gets or holds, can't be carried out as a whole, and the rest can be one move with it, as of `todo.md`, or a line of it, to `notes/todo.md` with a link `notes`: only the reply's new files are made then, and what is in the folder stays as it was. The same goes for a reply that deletes `documentation/guide.md` and lists `docs/guide.md`, with `docs -> documentation` and the link kept, since it names one file by two names. Only the space's folder itself may be behind a link, since a person may open a space through one: its own path is resolved, as the origin resolves it.
  - What the turn's own tools changed stays as they made it. The reply's text is not written over a file that `git status` says they changed, nor in place of a link that they made or whose file they wrote: with `CLAUDE.md -> AGENTS.md` in the space, a change made by the name `CLAUDE.md` is saved as `AGENTS.md`, where `git status` shows it, and the link stays. Where the reply lists `AGENTS.md` too, with another text or none, it means two files, and its text for `CLAUDE.md` takes the link's place. A link whose file already holds the reply's text stays too.
  - Of the files the runtime leaves alone, below a link or where it keeps its own (a hook that a command set up under `.git`, say), a listed one counts as changed when it was written since the turn began (a resumed turn: since it resumed) and is not empty, or when it already holds the reply's text, or, listed without a text, when it is there, or gone for a deletion. A reply that lists only such files is not run again as one whose files are missing. For one with a text, or to delete, that nothing has changed by the end of the turn, a line under the reply says so, and another names the files kept as they were (above), those of a first reply whose turn ran again included.
  - A file the reply overwrites is replaced by a new one, so a hard link elsewhere keeps what it held. The new file keeps the old one's permission bits and, as far as the runtime may give them, its owner and group; where the group cannot be kept, the group the new file gets instead has no more access than everyone else. ACLs and extended attributes are not carried over, and on Windows the new file takes its folder's ACL. Folders the path needs are made as `create_dir_all` makes them. Only in a folder the runtime may not write, which takes no new file, is a file it may write written in place, and then only one that no other hard link names. A folder the runtime may enter but not list fails the write, and the save of a file in it, where a plain write and read went through: each folder of a path is opened to walk it with no link followed.
  - Nothing is written, renamed or deleted where the runtime keeps its own files, which the save leaves out too: `.instafy/` at the top of the folder and any `.git` or `.bind` folder, in any letter case and in the other spellings that a Mac's APFS disk takes for these names. Only a folder above one of them that a reply deletes whole takes it along. A file a reply or a write-scoped worker returns there is left alone, logged and left out of the receipts, so a reply cannot, for one, give the workspace's `.git/config` a filter whose command a later git there would run.
- **The `git status` delta, as a fallback.** The runtime takes a bounded `git status` snapshot before and after the turn only when the turn was expected to change files (`runtimeExpectations.workspaceFileChanges`) or is read-only. It uses the delta as the path list only when a turn that was expected to change files reported none. In that delta, an already-dirty tracked or untracked nested file still counts when its content changes during the turn. The snapshot needs a git checkout of the workspace: the canonical `.instafy/.git`, which the origin creates only when the space has a git remote, or the workspace's own `.git`. Without either there is no delta.
  - A `D` in the delta is a deletion only when the folder holds nothing at that path as its disk resolves the name, or holds a folder there and git's work-tree column says the tracked file is gone (a file the turn replaced with a folder). A file that `git rm --cached` left (an ignored `.env`, say) and, on a disk that ignores case, the old name of a rename that only changed case are not deletions: the turn neither lists nor saves them as one, and it lists such a rename's new name as changed, since it is the file the old name held. Taking paths from the delta never changes the folder.
  - The origin this runtime hosts serves the same folder, so the checkpoint never asks it to delete a path the folder still holds in any spelling, or one below a file that took its folder's place. The git sync that follows records those paths from the folder, so file-and-folder swaps, and a case-only rename on a disk that tells case apart, are saved. On a disk that ignores case, the saved version keeps the file's old name. An origin elsewhere serves a folder of its own and still gets every deletion. A `git rm --cached` is not saved: a save cannot stop tracking a file the folder still holds.
- **The files `/skills import` installed**, with or without `--start`, behind the gates a model turn's files pass: the job commits to the workspace, its write scope is not read-only, and it has a verified workspace token bound to its run. That token alone does not prove the run may write, because a job without the separate workspace token falls back to its controller token, so the controller checks write permission again when the checkpoint asks for a lease. The import records the checkpoint's outcome as an `origin/apply` artifact tagged `lane: "skills/import"`, or as `origin/apply-skipped` or `origin/apply-error`. A failed checkpoint does not fail the import.

A file a turn changed but did not report, and that no delta caught, stays unsaved until a later `/sync`. Skill imports and updates can also leave changes for a later `/sync`.

- For `--overwrite` and `/skills update`, a canonical checkout served by this runtime includes a removed file in the same Git save when it was tracked and its kept copy matches the saved blob. The import never asks another origin to delete files. Removals that cannot be confirmed, including an edited file or a deletion made before the update, stay out of this checkpoint. Review them before a later `/sync`. The replaced folder itself stays on that node, in `.instafy/replaced-skills/<skill>`, at most until the next update of the same skill: it is gone earlier when the [checkout is deleted](Runtime-Machines.md#workspace-durability). The same update again replaces nothing, so what the first one kept stays. No save or listing includes the folder.
- An import that fails while moving skills into place reports the skills it already installed, but does not checkpoint them. A later `/sync` saves them.

Nested `.git` configuration is untrusted. Runtime and origin dirty-file discovery use an isolated temporary Git directory containing only a validated HEAD and copied index, pin the work tree inside the workspace, ignore system/global/repository configuration, reject gitfiles and symlink/out-of-workspace metadata, disable hooks/fsmonitor, and enforce bounded output and time. Fingerprints are private implementation data with file-count and byte budgets; they never appear in descriptors, messages, logs, or model context.

The workspace's own repository is read with the same care. A turn can write that repository's settings (its config, its `info/attributes`, its hooks folder), any save can write a `.gitattributes` that names a filter, and the computer has a home and a system git config of its own. Each can name a program, and git would run it as the runtime, in every later job, with that job's credentials in the runtime's environment. So no git that runtime-agent starts on its own runs what they name. `packages/runtime-agent/src/git_env.rs` builds every such command, and no other file of the crate starts git:

- **The isolated builder** (`IsolatedRepository` in `packages/origin-http-server/src/untrusted_git.rs`) runs every command that reads files or history, and the one that moves a branch: the status read, the put-backs (`restore`, `clean`) and the reads of a saved file, the Claude Code pre-flight, a turn folder's snapshots, the scaffold's reads and its first commit, the listing of tracked pack files, the look for files a skill update removed, and the routing pre-observation. git takes `HEAD` and the index from the repository's real git folder, the objects from its object store and the refs from where they are. Everything else a git folder shares (the config, `info/attributes`, `info/exclude`, the hooks folder, `shallow`, the list of linked work trees) it looks up in a temporary folder outside the workspace, which the runtime wrote a moment before and which holds only data: the settings the origin keeps in a checkout of its own (repository format, file mode, letter case, Unicode names, links, object and ref format, a remote's URL and fetch refspec, `user.name` and `user.email`), `core.checkStat` and `core.trustctime`, `core.sparseCheckout` and `core.sparseCheckoutCone`, `core.autocrlf` and `core.eol`, `core.sharedRepository`, a branch's upstream (`branch.<name>.remote` and `branch.<name>.merge`), a remote's `pushurl` and its fetch refspec in any form, and a copy of `info/exclude` and of `shallow`. The config of a single work tree (`config.worktree`, where `extensions.worktreeConfig` is on) is read the same way. The environment is a short allowlist without `HOME`, the global and system config are off, and hooks, the file monitor, every transport and automatic maintenance are off on the command line. `.gitignore` and `.gitattributes` files apply as before, but nothing defines a program an attribute could name.
- **The pinned builder** runs the few commands that have to work on the real git folder: reading and writing `user.name`, `user.email` and a turn folder's two stat settings, asking where a repository is, and asking which attributes a path has (`git check-attr`). It has the same environment and the same switches and reads the repository's own config, so it never runs a command that runs what a config names. `git merge-file` and the reading of the home and the system config run the same way, in a temporary folder and with no repository. Only that reading and the question about attributes get those two configs, since a person's own settings answer them.

What this changes where a repository relied on such settings:

- No filter program runs, Git LFS included. For the canonical `.instafy/.git` nothing changes in meaning, since the origin stores a file's bytes as they are. In a folder's own `.git`, what git stored of a file with a filter is not what the file holds. So a tracked one that git has to read again shows as changed, also when nobody changed it, and a put-back leaves every changed file to which an attribute gives a filter as it is, whether or not the filter is set up: it logs the file and does not report it as put back. The `.gitattributes` files in the index, `info/attributes` and the attributes file a config names decide that, and the `.gitattributes` files in the folder where the turn left them as they were, so a turn keeps none of its changes by writing a `.gitattributes`. A turn that can write the git folder could always keep them, by a commit.
- `.gitattributes` rules for line endings and encodings still apply, and so do `core.autocrlf` and `core.eol` in the repository's own config. Where that says nothing, the person's home config counts, and then the system config, where git's installer for Windows puts `core.autocrlf`, but only for a folder's own `.git`: the canonical `.instafy/.git` stores a file's bytes as they are. `core.safecrlf`, which only warns or refuses when a file is added, counts from no config.
- No hook runs, `info/attributes` only tells which files have a filter, and `info/grafts` is not read. Of the home and the system config the person's line endings, their ignore file and their attributes file still count, all as data. The ignore file (`core.excludesFile` in `~/.gitconfig`, else in `~/.config/git/config`, else in the system config, else `~/.config/git/ignore`) is given to git as a list of patterns. The runtime reads the line endings and which ignore file it is once per process, and when git cannot read one of the two configs, or not within 5 seconds, neither counts until the next reading. The home folder is `HOME`, else `USERPROFILE`, and without one neither counts. The attributes file (`core.attributesFile`, else `~/.config/git/attributes`) only tells which files have a filter. `core.excludesFile` in the repository's own config counts in place of the person's, as before. No presentation setting is carried, so the merge of a turn folder's file no longer follows a home config's conflict style. The repository's other work trees are not known, so a pre-observed `git branch` does not mark a branch that one of them has checked out.
- A git that reads a status or a diff is told not to look inside a nested repository that the index lists as a submodule (`--ignore-submodules=dirty`): it starts a git of its own there otherwise, which reads the nested repository's settings. A new commit there is still listed. For the status of the workspace the runtime then looks for uncommitted edits itself, with the isolated builder, in each checked-out submodule of the workspace's repository and of the repositories nested in it, and in the submodules of those. A submodule of the workspace's own repository whose git folder is the `.git` in it is listed by its changed files. A checkpoint saves those like any others in a folder with a `.git` of its own; where the space's `.instafy/.git` lists the submodule, a save takes nothing of it. Any other submodule that holds edits, and every one further down, is one changed path, as plain git lists it, and a checkpoint saves nothing of it. That path has a fingerprint of the files git lists as changed inside, by their times and sizes, and of the commit they are changed from, so a further edit counts as a change too, committed or not. Once a change that an attempt's tools made in such a submodule shows, no text its reply gives for a file in it is written. A read-only turn's put-back brings back nothing that a submodule holds, and never reports one as put back. New commits, edits and new files are listed also where a setting says to ignore them (`ignore` in `.gitmodules`, `status.showUntrackedFiles`). A submodule that cannot be read is logged, and edits inside it are not listed. One whose config git cannot read still makes the whole status fail, since git opens that config for every status. A nested repository that is listed by its files is asked for its submodules only when it has a `.gitmodules` file. The origin's own list of unsaved files goes without that look for the submodules of a nested repository, and so do a pre-observation's `git status` and `git diff`, which cannot ask for it either: no option for it is on the list of what one accepts ([Routing Preflight Contract](Multi-Agent-Evaluation.md#routing-preflight-contract)).
- A folder with no repository of its own gets no status and no put-back, also when it lies inside another repository: plain git read the one above it. A `.git` file (a linked worktree, a submodule) keeps working. The work tree is always that folder: `core.worktree` is not followed. A repository that belongs to another user is read whatever the person's `safe.directory` says of it, since nothing it names runs. The status is also unavailable while the runtime's temporary folder is gone, cannot be written or lies inside the space's folder, and a Claude Code turn then does not start, as with any status that fails.
- The scaffold's first commit (`Space created`) is built with `write-tree`, `commit-tree` and `update-ref` instead of `git commit`: no commit hook runs, and its author is the repository's own `user.name` and `user.email`, or `Instafy Studio`, never the identity of a home config. On an ordinary repository the commit and its reflog line are the ones `git commit` made. A folder in the place of one of the scaffold's files is no longer added. A hosted checkout whose repository is there and does not open counts as holding a history, so nothing is written there.
- A routing pre-observation's `git` and `instafy git` commands are run by the runtime's own isolated git, the latter on the folder's `.instafy/.git` (and not at all in a folder without one), with nothing of the job's environment. Its status takes no index lock.
- A partial clone as a folder's own `.git` is not fetched from: a command that needs a missing object fails, and a put-back that needs one is logged as not done. So is a new file that git leaves where it is, one inside another repository say.
- Not carried over are the settings that the repository's config includes from another file (`include.path`) and those a person's config includes for some folders only (`includeIf`), so where only such an include turns `core.autocrlf` off, a put-back writes CRLF. Nor is where a push goes when that is not the upstream (`@{push}` in a pre-observation names the upstream then, or fails), `core.longpaths` of git for Windows, and `core.symlinks` from the home or the system config.

What it does not cover: a process with a shell that runs as the runtime's user can still write the temporary folder in time or put another `git` first on `PATH`, so this guards against writers that cannot run commands and against settings left behind for a later job, and is no sandbox. The pinned commands are safe by the list of what they can run, not by construction. Nor does it cover git that the runtime does not start itself: the embedded engine's own git, the Claude Code program's own git, `instafy git` when a model or a person runs it, and the site backend's save. The origin's git, some of which a job runs in its own process (putting back bundled files, an isolated worker's commit), works on the real `.instafy/.git`, whose config the origin reduces to data before each command, with hooks, the file monitor and the home and the system config off.

Regression coverage:

- `packages/frontend/tests/playwright/smoke/agent-embedded-git-repo.spec.ts` proves a protected checkpoint commits and pushes a model edit without turning the embedded repo into a gitlink.
- `packages/runtime-agent/src/jobs/workspace_change_detection.rs` covers canonical `.instafy/.git`, already-dirty same-status rewrites, metadata preservation, and fingerprint budgets.
- `packages/runtime-agent/src/jobs/mod.rs` and `packages/runtime-agent/src/jobs/workspace_commit.rs` cover a delta's `D` for a file `git rm --cached` left, file-and-folder swaps and case-only renames, in the turn's receipts and through a real origin.
- `packages/runtime-agent/src/jobs/mod.rs` and `packages/runtime-agent/src/jobs/workspace_commit.rs` also cover a reply's file below a link, at a link and with a hard link elsewhere, a reply that also deletes or rewrites the file a link leads to, a case-only rename below a link (on disks that tell case apart too), a link to a folder, a file or nothing named like the space, a space folder reached through a link, kept permissions, a file in a folder that takes no new file, the runtime's own files, and a save whose read follows no link; `packages/runtime-agent/src/jobs/scoped_worker_tests.rs` covers a write-scoped worker's file among the runtime's own; `packages/origin-http-server/src/workspace_fs.rs` covers the no-follow replacement that keeps a file's permissions, owner and group, the folders it makes, and the write in place where a folder takes no new file.
- `packages/origin-http-server/src/untrusted_git.rs` covers configured process/filter isolation, `core.worktree` escape resistance, unusual filenames, and unsafe `.git` rejection.
- `packages/origin-http-server/src/untrusted_git_isolated_tests.rs` covers the two builders on a repository with a filter, one in the config of a single work tree, a merge driver, a diff driver, a textconv, an external diff, a file monitor, hooks, an include, an attributes file, a signing program and a promisor remote planted: none runs for any command the runtime uses, no setting of the kinds that name a program is passed on, each command prints what plain git prints of the same repository with nothing planted, and plain git with the runtime's earlier options runs them. It also covers every layout plain git accepts (a `.git` folder, link or file, a linked worktree, a split index, no commit yet, a shallow clone, reftable and sha256) and none it refuses, refs read from and moved in the real git folder, the settings that count, a sparse checkout, line endings, a branch's upstream, an index shared with others, a case-only rename, the temporary folder and a repository above it, submodule entries, the environment a git gets, transports, and maintenance.
- `packages/runtime-agent/src/git_env.rs` proves that no other file of the crate starts git, which repository a workspace's git reads, that the person's ignore file and line endings are found by reading the home and the system config as data and count where git lets them, and which files have a filter.
- The runtime's own git is covered where it runs, each with programs planted in the repository's settings and plain git as the comparison: the status read, edits inside submodules and the person's ignore file (`jobs/workspace_change_detection.rs`), the read-only put-back, line endings, files with a filter and attributes a turn wrote, the routing pre-observation (`jobs/mod.rs`), a held page's files (`jobs/space_pages.rs`), a turn folder's snapshots and its submodules (`jobs/turn_folder.rs`), the scaffold's commit against `git commit` on a twin (`jobs/learn.rs`), the listing of tracked pack files and a repository of another user (`jobs/runtime_pack_files.rs`), the look for files a skill update removed (`jobs/skills.rs`) and the Claude Code pre-flight (`claude_code/preflight.rs`).
- `packages/origin-http-server/src/git.rs` verifies embedded `.git` restoration and canonical sync behavior.
- `packages/origin-http-server/src/git.rs` also pins the low-speed values on every server git command and proves that fetch, push and ls-remote against a remote that accepts the connection and then stalls (silent, or headers then silence) fail with `Operation too slow` within a test-shortened window.

Recommended (no token copy/paste):

```bash
instafy login
git clone "<git-base>/<uuid>.git"
```

`instafy login` installs a git credential helper which mints short-lived scoped tokens automatically when Git asks for credentials. It answers
only exact hosts: the hosted git service (`git.instafy.dev`), the configured controller's host, the host of
`ORIGIN_GIT_REMOTE_URL`, loopback and the local stack's single-label service names (`git-edge`, `git-shard`, `git-shard-<n>`).
A dotted host that merely starts with one of those names is not answered. Name any other git host in
`INSTAFY_GIT_HOSTS` (comma-separated).

### The index of a checkout

A workspace runtime or Desktop origin keeps its checkout's repository in `.instafy/.git`. The
agent's and the person's own git (`instafy git ...`) use the same index and take its lock,
`.instafy/.git/index.lock`, without any lock of the origin's. Git writes no owner into that file,
so the origin cannot tell a lock that a killed git left behind from one in use, and never removes
one. On Linux git is killed when a program cuts a file short that git is reading (SIGBUS), and
when memory runs out. So on Unix no git that the origin starts takes that lock at all
(`packages/origin-http-server/src/checkout_index.rs`):

- **A command that writes the index** runs on a copy of it. The origin takes the lock itself, by
  making a folder at `index.lock`, which refuses any other git as git's own lock does. In the
  folder are the copy and `owner`, on which the origin and the git it starts hold an `flock`.
  When git has ended, however it did, the origin puts the index that git wrote in place of the
  checkout's, and removes the folder.
- **A checkout that follows what others saved**, or that goes back from another branch, moves as
  a whole or not at all. Its files, its index and its branch change under one such lock. When
  git is killed halfway, or the branch cannot follow, the origin puts the old index back, and
  the old version of each file that git had changed. As with git's own commands, an edit that is
  in the way stops the move before anything changes, and an ignored file of the same name does
  not. A save that meets a move that is not done yet fails: it may have read files of both
  versions. A rolling save may keep those in its recovery slot, until the next one.
- **An origin that dies** leaves the folder. Nobody holds the `flock` once the git that it
  started has ended as well. The next origin that starts there, or the next command that writes
  the index, does then what the dead one would have done, and clears the folder. While that git
  still moves the checkout, or files cannot be put back, no origin starts there. What is no
  folder is never removed, changed or followed.
- **A lock that is already there** means that the index is in use. The command gets the answer
  git itself gives then (`Unable to create '.../index.lock': File exists.`), and the origin asks
  again a few times, for about 0.75 seconds in all.
- **`status` and `diff`** take no lock to note the times of files that they read again
  (`GIT_OPTIONAL_LOCKS=0`, `diff.autoRefreshIndex=false`), so they read them each time until the
  next save or move. A refresh that has nothing to do takes no lock either, unless somebody left
  a merge, a cherry-pick, a revert or a rebase there.
- **A command that was killed before it changed the index** runs once more. A `commit` does not:
  it may have moved the branch already.

What this does not cover:

- A lock left by a git that the origin did not start: the agent's or the person's, the runtime
  agent's own, or that of a site backend's saves (`instafy-bind`). Until somebody removes
  `.instafy/.git/index.lock`, saves answer that the index is in use, and an origin does not start
  there once others have saved something.
- Lock files of refs that a killed git left: `HEAD.lock`, that of the space's branch below
  `refs/heads`, and any below `refs/remotes`. Until somebody removes them the checkout does not
  follow others, and an origin may not start there.
- A git that fails by itself halfway, as on a full disk, or that is killed twice while it puts
  files back for a discard. The files that it had changed by then count as edits.
- An origin that dies while git refuses a move: a file that somebody had removed may be back
  then. Or while it puts files back: the next origin does not wait for that git.
- An edit that looks like a file that git had begun to write, when a move is taken back: a new
  file with nothing in it, or what others saved, cut to a multiple of 4096 bytes. Or an edit made
  just as the origin puts that very file back.
- A sparse checkout, or a file marked `skip-worktree` or `assume-unchanged`. When git is killed
  while it changes such files, the checkout may not follow others any more.
- Files whose ends of lines or encoding come from a `.gitattributes` that is not saved yet. What a
  killed git had written of them counts as edits.
- A program that removes the origin's folder while a command runs, as `rm -r` does and `rm -f`
  does not. The command then fails, or is asked again.
- A file in that folder that is neither the origin's nor git's, such as a `.DS_Store`. The folder
  then stays, and any other git is refused, until somebody removes it.
- An older version of the origin. It does not start beside a folder that a newer one left, until
  somebody removes that.
- The local commit that an apply makes, which puts the index back without the lock, and a turn
  folder ([Local-Engine Turns](Local-Engine-Turns.md)) that is cloned while the origin holds it.
- A file system without `flock` or hard links, and Windows. There git works on the index itself.

Leave that folder to the origin: only what is in it can take back a move that was cut off.
Whoever removes a lock, that folder or the index by hand runs `instafy git reset` next. Where the
index is behind the branch, the next commit takes back what the branch already has.

The commands that write the index start none of git's automatic maintenance, and refuse an index
that is a link or no regular file.

### Controller-only disposable repository cleanup

Trusted backend automation can remove an exact disposable project repository without SSH access
to a shard. This capability is intentionally separate from human and runtime Git access:

1. Use an unscoped controller-internal or Supabase service-role bearer to call
   `POST /projects/<uuid>/git/access_token` with
   `{"scopes":["git.delete"],"ttlSeconds":60}`.
2. Send the returned token as a bearer credential on exact
   `DELETE <git-base>/<uuid>.git`.

`git.delete` must be the only requested scope, always mints with a fixed 60-second lifetime, and
cannot be minted by a human session or any scoped runtime, job, or origin token. Git Edge requires
authentication for this operation even when the local-only `GIT_EDGE_SKIP_AUTH` switch is enabled.
A successful
deletion returns `204 No Content`; an already-absent repository returns `404 Not Found`, which
callers may treat as an idempotent cleanup result only with the matching acknowledgement below.

Git Shard independently verifies the signed bearer against `GIT_JWKS_URL` and `GIT_AUDIENCE`
(the same values used by Git Edge), then requires the exact project binding, protocol, sole scope,
and absence of runtime/origin/lease/run bindings. This keeps rolling upgrades fail-closed if a new
shard briefly receives traffic through an older edge.

New shards attach a fixed, status-bound acknowledgement which Git Edge validates and preserves:

- `204 No Content` with `X-Instafy-Git-Delete-Result: deleted-v1`
- `404 Not Found` with `X-Instafy-Git-Delete-Result: absent-v1`

For a delete request, Git Edge turns every missing, duplicated, mismatched, or unexpected upstream
acknowledgement/status into `502 Bad Gateway`. This prevents an older shard's ordinary Smart HTTP
`404` from being mistaken for deletion during a rolling upgrade. Cleanup automation must require
the exact header/status pair; an initial cleanup normally observes `deleted-v1`, and a second exact
`DELETE` provides readback proof as `404` plus `absent-v1`.

Request headers whose names start with `X-Instafy-Git-` are reserved for messages between Git
Edge and Git Shard. Git Edge drops every client-supplied header in that namespace before it
proxies a request.

The route has no compatibility variants: a query string, trailing slash, Smart HTTP subpath,
non-canonical UUID, or different HTTP method does not authorize deletion. The private shard repeats
the exact-root validation; refuses symlinks, non-direct children, non-directories, cross-filesystem
entries (including nested mounts), and directories that do not have the structural markers of a
bare Git repository; and never auto-initializes a repository while handling `DELETE`.

## Hosted workspace gateway

The Workspace Gateway is `origin-http-server` started with `ORIGIN_MULTI_TENANT=1`. One process
serves every hosted space from its canonical repository, `<ORIGIN_GIT_REMOTE_BASE_URL>/<space
id>.git`, and keeps no working copy: nothing it writes to its disk is ever the only copy of a save.
The code is `packages/origin-http-server/src/hosted/`. Workspace runtimes and Desktop origins
(single-tenant origins) keep their checkouts and are described in
`packages/origin-http-server/README.md`.

### Configuration and start

The gateway refuses to start when:

- `ORIGIN_GIT_REMOTE_URL` is set to anything but blank. It would route every space to one
  repository; the gateway builds each space's URL from `ORIGIN_GIT_REMOTE_BASE_URL`, which is
  required.
- `ORIGIN_STAGING_ROOT` is set, even to a blank value. Uploads are staged in the gateway's own
  cache.
- `ORIGIN_GIT_BRANCH` is set to anything but `main`.
- `ORIGIN_GATEWAY_GIT_AUTHOR_EMAIL` is `origin@instafy.dev`, the address workspace runtimes and
  Desktop commit under by default.
- `ORIGIN_CACHE_MAX_BYTES` is set to a non-blank value other than a positive whole number of bytes
  (blank means the 20 GiB default).

The gateway commits as `ORIGIN_GATEWAY_GIT_AUTHOR_NAME` / `ORIGIN_GATEWAY_GIT_AUTHOR_EMAIL`. Without
them it uses `ORIGIN_GIT_AUTHOR_NAME` / `ORIGIN_GIT_AUTHOR_EMAIL`, except that the runtimes' default
address `origin@instafy.dev` is replaced by `gateway@instafy.dev` with a warning; with neither set,
the address is `gateway@instafy.dev`. The gateway recognizes its own commits by that address (import
receipts, restores), so choose it once.

Before it listens, the gateway opens its mirror cache, `.git-cache/` under its workspace root
(`ORIGIN_WORKSPACE_ROOT`; mode 0700, and a link in its place is refused), empties the cache's
scratch folders, and removes the locks a git process that was killed left in any mirror. It
touches nothing else in the workspace root.

Run the gateway with an init as PID 1 (`docker run --init`, or `init: true` in Compose, as
`docker/docker-compose.runtime.yml` does), so any process the server leaves behind is reaped.

The gateway stops on SIGTERM, which `docker stop` sends, the same way as on SIGINT: it stops
taking connections and lets the requests in progress finish for up to eight seconds, inside
Docker's default ten-second stop timeout. A request still open then gets no answer. Git work the
gateway has already started is not cut short: a mirror fetch, a cache sweep packing a mirror, or
the git command of a request it stopped waiting for keeps the process running until that work
returns, and the process then exits with status 0. Work that outlasts the stop timeout is killed
with the process (`docker stop` sends SIGKILL at ten seconds, exit 137), and the next start
removes the locks it left in its mirror. A stop that kills at once (`docker rm -f`,
`docker kill`) skips all of this and cuts every request in progress. Requests that arrive while
the gateway is down still fail unless another gateway can take them.

### Mirror cache

`.git-cache/<space id>.git` is a bare mirror of the space's canonical `main` (and, for a moment at
a time, of a recovery commit a read asked for). Deleting a mirror, or the whole cache,
only costs a fetch.

- Fetches of `main` run once per space at a time, in a task of their own. A plain read reuses a
  fetch that finished in the last two seconds, while the mirror it filled is still the one on
  disk, or joins the one running; a write waits for a fetch that started after it arrived. A read
  waits at most ten seconds for a fetch, a space's first clone included, and a write as long as
  its own budget allows (see [Writes](#writes)); either is then answered 503 `fetch_pending` while
  the fetch goes on. A fetch is stopped after five minutes. A failed fetch is an error, never older
  data: a canonical repository out of reach is 502 `canonical_unreachable`.
- Recovery refs are not fetched that way. A `?ref=` read (also `ref` on the diff and
  review routes), a restore's fetch and removal of such a ref, a dismissal and the
  `GET /git/recovery` list (after its read of `main`) run their git commands for those refs
  against canonical inside the request, for at most 60 seconds, and are not answered
  `fetch_pending` for that wait.
- A mirror damaged on the gateway's disk (a lock a killed git left, a missing or corrupt object,
  what a full disk left behind) is thrown away and cloned again. A read or write that finds the
  damage is answered 503 `mirror_reset` meanwhile. Damage on canonical's side, or a transfer cut
  off part way, is a 502 and the mirror is kept.
- A full disk is answered 503 `disk_full` wherever a write or fetch finds it, and starts a sweep.
- Every ten minutes a sweep removes scratch older than an hour and, while the mirrors together
  exceed `ORIGIN_CACHE_MAX_BYTES` (default 20 GiB), the least recently used mirror that nobody
  has used for an hour. The cap is soft: mirrors in use are never removed for it. When the cache's
  disk has less than 2 GiB free, the sweep removes mirrors nobody holds, however recently used,
  to cover the estimated shortfall. If a request still holds a mirror at eviction time, the sweep
  skips it and tries the next only if the disk still reports low space. This low-space step tries
  each candidate at most once. The sweep also packs a mirror past git's own `gc --auto` limits
  (about 6,700 loose objects or 50 packs); git never runs maintenance in a mirror on its own.

The 503 answers (`fetch_pending`, `mirror_reset`, `disk_full`, and `writes_busy` below) carry
`Retry-After: 2`, which browsers can read: the gateway exposes `Retry-After`, `X-Instafy-Rev` and
`X-Instafy-Blob` through CORS. Reads fetch with a `git.read` credential minted with the gateway's
`ORIGIN_INTERNAL_TOKEN` (or the caller's token). Writes
exchange the caller's own `fs.write` token for `git.write` right before each push, never the
gateway's credential, and every `fs.write` request must hold the caller's live workspace lease.

### Reads

- `/entries`, `/files/<path>` and `/raw/<path>` show canonical `main`; with `?rev=<commit>`, a
  commit `main` reaches (`main` is fetched once when the mirror does not have it yet); with
  `?ref=<recovery ref>`, that ref's commit, read on canonical by exactly that name.
  `rev` and `ref` together are 400 `invalid_ref`.
- Every read that looked at a commit answers `X-Instafy-Rev` naming it (for `?ref=`, the ref's own
  id), errors included. A space without `main` answers an empty root and no header. Files carry
  `X-Instafy-Blob`, and listings carry no modification time.
- A 404 is `not_found` only when the commit's tree has nothing at the path. A folder where a file
  was asked for, a link, a submodule or a reserved path is `unsupported_entry`, and a `rev` or
  `ref` that does not resolve is `rev_not_found`. A file over 20 MiB is 413 `too_large`.
- `GET /git/status` answers `stateless: true` with nothing unsaved, for every space and without a
  fetch. Studio reads that flag to pick one Save and History (see
  [Saving files in Studio](#saving-files-in-studio)).
- `GET /git/history?limit&skip` lists `main`'s first-parent history, up to 50 commits a page (8 by
  default), with `hasMore`.
- `GET /git/diff` and `GET /git/history/review` answer a commit the space does not have with 200,
  an empty answer, `error` and `code: "rev_not_found"` (clients read a 404 on these two routes as a
  space without versioning), and remember that commit for 30 seconds without fetching again. A
  diff `base` the space does not have is left out, so the change shows against the commit's first
  parent.
- `GET /git/recovery` lists unsaved work as single-tenant origins do. A restore commit counts when
  the gateway's address, `origin@instafy.dev` or `gateway@instafy.dev` committed it.

### Writes

Each write is one commit on canonical `main`. The gateway builds it from git objects in a
quarantine of its own, pushes it as a fast-forward of the `main` it built on (create-only for a
space without `main`), and moves its objects into the mirror only after the push landed, so a
refused write leaves nothing behind.

- `POST /apply` (multipart) and `POST /apply-json` take the single-tenant manifest (its
  `keepChanged` is ignored here) plus `baseRev`, the `X-Instafy-Rev` the client read at, and
  `expected: {path: blobId | null}`, the blob each path held when read (`null`: absent). A path
  that changed since is 409 `head_moved {head, paths}`, and nothing is saved. Without `baseRev`
  (other than for an import) only the paths named are changed, and the save is logged under the
  target `origin_apply_no_base_rev` with the client's `X-Instafy-Client` label. Deleting a folder
  needs `baseRev` (400 `delete_requires_base_rev`). The answer is `{rev, baseRev, committed,
  fileCount, bytesWritten}`, with `committed: false` when the save would not change `main`'s tree.
- Refused, with nothing saved: 400 `unsupported_entry` (a link or submodule written over), 409
  `path_type_conflict` (a file where a folder is, or the reverse), 409 `path_alias` (a new path
  `main` holds under another spelling a disk that ignores case or Unicode form takes for it, with
  case folded fully, so `Straße.md`, `STRAẞE.md` and `STRASSE.md` are one name), 422
  `ignored_path` (a new file the space's `.gitignore` ignores), 422 `excluded_path` with a `reason`
  such as `secret`, `attachment` (a chat upload) or `excluded` (build output, dependencies, Instafy
  files), 422 `policy_rejected` (a file over 20 MiB), and 502 `push_rejected` (canonical refused
  the push).
- A person's write is authored by the per-space pseudonym and display name the controller puts in
  their token (`author_name`, `author_email`; only addresses under `@users.noreply.instafy.dev`
  count), the rule Desktop saves by. A job's token, or one without those claims, is authored by the
  gateway, and the gateway is always the committer, so no user id or token subject reaches history.
  A caller's `commitMessage` keeps its prose; control characters other than newlines and tabs are
  dropped, it is cut at 16 KiB, and the `Instafy-` trailers git reads in its last paragraph are
  removed (`Instafy-Resolved-By` stays). Without one, the subject is `Update <path>`, `Delete <path>` or
  `Update <n> files`.
- Imports are writes whose token carries the `workspace.import` scope, which the controller adds
  to its import tokens. Only they may send an `idempotencyKey` (400 `idempotency_requires_import`
  otherwise). An import's commit carries `Instafy-Apply-Key`, `Instafy-Apply-Fingerprint`,
  `Instafy-Apply-Files` and `Instafy-Apply-Bytes` trailers, and is made even when it changes
  nothing: that commit is its receipt. An import leaves out the paths a save may never hold and
  lists them in `skippedPaths` instead of being refused. A repeat with the same key answers the
  first answer's counts with `replayed: true`, and a different fingerprint is 409 `idempotency_conflict`. `POST
  /apply/status {idempotencyKey, requestFingerprint?}` finds the receipt on `main` (a commit under
  the gateway's address, at most 31 days old by its committer date) and answers `{status:
  "succeeded", rev, baseRev, fileCount, bytesWritten}`, or 404 `not_found`; it takes an import
  token only (400 `idempotency_requires_import` otherwise), and a different `requestFingerprint`
  is 409 `idempotency_conflict`. Imports, and the
  controller's managed-files applies (`autoCommitAfterApply`), add ignored files as tracked content
  and are not refused for `path_alias`.
- `POST /git/revert-commit {commit, base?}` saves the inverse of a saved commit, merged onto
  `main` (409 `revert_conflict` when later changes overlap, 409 `path_alias` when it brings back a
  name `main` holds in another case or Unicode form, as for a save). A merge or a first commit
  needs `base`, which must be an ancestor of `commit`.
- `POST /git/recovery/restore` and `POST /git/recovery/dismiss` follow the single-tenant rules
  (one restore plan, `src/restore_plan.rs`).
- `POST /git/sync` commits nothing: with `{expectedRev}` it checks that the commit is on `main`
  (409 `rev_not_on_main` otherwise) and otherwise answers `main`. `{mode: "refresh"}` is 400
  `not_supported`, and so is `POST /git/revert`: there is no working copy to refresh or discard.
- `/apply`, `/apply-json`, `/git/revert-commit` and `/git/recovery/restore` take one of four write
  slots shared by all spaces, and imports one of two slots of their own. A slot is let go while the
  write waits on canonical, and before its push. A write that waits ten seconds for a slot (an
  import, 60 seconds) is answered 503 `writes_busy`.
- A push that loses the race to another save fetches `main`, builds the change again and retries,
  at most five attempts within ten seconds for a person's write (840 seconds for an import), and
  then answers 409 `main_busy`. A push that ends without an answer is settled by fetching `main`.
- The controller's imports ask a busy gateway again within their budget (any 503 with
  `Retry-After`, the four 503 codes above, and 409 `main_busy`). Its managed-files bootstrap reports
  `workspace-busy` on a 503 and is tried again later.

## Concurrency (human-style)
- Agents/runtimes work on branches or local commits.
- To update `main`, they: `fetch main → merge → push` (FF-only). The local commits keep their ids
  under at most one merge commit; nothing is rebased or forced.
- If push is rejected, they fetch and retry; on conflicts `main` keeps its copy and the local copy
  goes to a recovery ref (`refs/instafy/recovery/<origin id>/<name>`) for the user or the agent.
- No global merge queue service; the git ref update is the serialization point.
- The Workspace Gateway builds each save on the `main` it just fetched and pushes it as a plain
  fast-forward. A lost race fetches, builds the save again and retries, and conflicts are checked
  against what the client read (see [Writes](#writes)); nothing goes to a recovery ref.

## History in Studio

The source-control drawer is History. It sends requests only once the project's default origin
is known to keep versions: a cloud space whose gateway answers `/git/status` with
`stateless: true`, or a Desktop space. While the mode is still being checked, History says it is
loading and offers Retry when the check got no answer. On a space with a stateful origin (see
[Saving files in Studio](#saving-files-in-studio)) or with no origin, History lists nothing and
says that this space's saved versions can't be shown there, pointing to Save version in Files;
the nav item keeps the name Changes on those spaces.

For one saved document or [GLB model](AR.md#compare-saved-models), open **History**
in the file toolbar, including from a chat.
Studio selects the previous save and compares it with the latest one. Choose either
version to compare a different pair. Selecting the other side's version swaps them.
For text, the comparison highlights the span from the first changed line through the last.
It reads UTF-8 documents up to 1 MiB and follows the exact path, so history under an
earlier name stays with that name. **Load older versions** searches the next eight
space commits, which may contain no edits to this document.

**Restore selected version** asks for confirmation before saving the selected file
as a new version of that path. Reopen History and restore the preceding version to
undo it. The save requires a clean editor and the same origin and file contents as
when the comparison opened. Desktop also checks the folder for unpublished edits.
Read-only members can compare versions. A draft stays in the editor and never appears
in the comparison. A whole-commit revert remains a separate action in the drawer.

Open **Map history** in a [workspace map](Previews.md) or its
`sites/<slug>/map.config.json` toolbar. The separate **History** action on the
JSON file compares just that document. Map history also finds edits to referenced
local GeoJSON layers, even if the configuration stayed the same. Each side
reads the configuration and its data at one commit. Both sides share a scale
and show saved points, lines, areas and notes. No historical site code runs
and no background tiles or other remote data are requested.

Studio supports version 1 and 2 maps with embedded feature collections or
local `.geojson` and `.json` files under the map's `data/` folder. There are limits
of 1 MiB per file, 4 MiB per map, 24 layers, 1,000 features or parts, 25,000
coordinates and 100 notes. Missing data can prevent a version from opening.
Warnings about an incomplete comparison prevent restoring that version.

On a stateless gateway, the confirmation lists the changed paths. Restoring
creates one commit for the title, notes and data, checking every dependency
against the latest map in the dialog. A draft or a conflicting change blocks
the restore. Changes to layer sources, scripts or other map settings are
comparison only. Desktop supports map comparison. The live page can lag the
saved map. Reopen **Map history** to undo a restore with another save.

In a conversation, **Use in chat** attaches the selected document, GLB or
map revision to the composer. It closes the comparison without saving or
sending. See [Work from a saved version](Artifact-Context.md#work-from-a-saved-version).

- **History** lists saved versions from the default origin, 20 per page with Show more where
  the origin pages history. Select a version anywhere on its row to expand or collapse its
  details. **Review version** opens the changes. **Revert** undoes those changes
  in a new version (`POST /git/revert-commit {commit, base}`) and never rewrites history.
  After Revert, Restore or Use this version saves a new version, Studio asks
  the single ready machine serving the hosted space to follow that version.
  This updates the current folder even when another machine saved the work
  being restored. A stopped machine stays stopped. The refresh preserves local
  edits. If it is blocked or cannot be confirmed, History distinguishes the
  saved version from the folder update. If the origin reports success but
  Studio cannot read the restore response, it checks saved versions and Unsaved
  work again. It does not repeat the write or ask the machine to follow an
  unconfirmed version.
  On a phone, reviewing a saved version or unsaved work replaces History with the
  same review sheet used in chat. Desktop reviews open in a workspace tab.
  A version is titled by what it did. A turn's save takes the person's request, as the chat
  showed it, in one short line (at most 72 characters, cut at a word): a link, typed with its
  scheme or without, keeps only its site's name (no path, query, port or sign-in), a word with
  `@` is left out, and so is the note to Octo in front of a scheduled run's or an unaddressed
  group turn's request; a hand-back takes the message its browser turn carried on. History is
  the whole space's, so only a chat everyone in the space can read gives its words: dispatch
  says on each job who can read its chat (`metadata.conversationVisibility`, `private` when the
  chat or a chat it is a thread of is private), and a private chat's save, a team plan's
  helper's and any other save without the person's words read `Save workspace changes`, as does
  a job that does not say. An Undo or a Revert reads `Undid "<that version's title>"`, with
  git's `This reverts commit <id>.` line in its body. A new space's first versions (the seed
  and the first write of its default files) read `Space created`, and History lists them, one
  after another, as one: the newest, which holds the space as its setup left it. A later write
  of newer default files reads `Defaults refreshed`.
- A failed turn can also offer one exact rolling save while its machine is
  running. The sender needs write access in the active space. Studio matches
  the receipt to the authorized recovery list by project, origin and revision,
  including when History hides the live slot. Confirmation saves the whole
  backup, which can include earlier edits. The list shows up to 200 paths.
  The request pins the listed ref and revision. A moved slot or conflict
  stops the restore without overwriting newer files or resending the turn.
- **Unsaved work** in History: work kept on `refs/instafy/recovery/*`, listed with
  `GET /git/recovery`. It includes what Undo of a stopped turn's unsaved change put back
  (`undone`, from a workspace runtime's or Desktop origin's `POST /git/revert {paths, keep: true,
  expected}`), titled "Edits undone from the chat" once the next save, refresh or stop has pushed
  it. Restore commits it as a new version
  (`POST /git/recovery/restore`); when files changed since, Studio asks per file (use the kept
  version, keep the current one, or ask the agent) and finishes with a `keep` list, or Cancel,
  which closes the choices and restores nothing else. "Use this
  version" reads the file at the ref and saves it on top of the head the restore reported. A read
  answers 404 `not_found` only when the path is absent from the tree at that commit,
  `unsupported_entry` when the path is a symlink or submodule (which reads and listings both
  hide), and `rev_not_found` when the ref no longer resolves. `not_found` at the ref becomes a
  delete only when a listing at the ref shows the ref still resolves without the path;
  `unsupported_entry` and an uncoded 404 write nothing, and `rev_not_found` reloads the list.
  Reads and listings at a ref carry `X-Instafy-Rev` set to the ref's tip, or no header; another
  commit means the entry moved and the list reloads, and a missing header never does. On a
  Desktop space it refuses a file the folder has uncommitted edits to, writes nothing over a
  symlink or nested repository in the folder (`unsupported_entry`), and sends the folder's current
  blob as `expected` (none when the folder lacks the path, which the origin enforces). A restore
  removes a recovery ref once `main` holds its work, all of it but what the person kept; a kept
  new name that a disk ignoring case takes for another file of `main` (`todo.md` beside `TODO.md`,
  `Docs/guide.md` beside a file `docs`) keeps the ref, because `main` holds that work under neither
  name, and so does any keep that chose no version on the `main` it is restored onto (`main` has
  no folder there, no file above it and no removal of a file the work changed that the merge
  conflicted with, as when the clash the person kept for has left `main` since, or a path the work
  added clashed only with the merge base's file). A kept name of the first kind is listed in
  `notRestored` with the reason `path_alias`, any other such keep with `nothing_to_keep`, and that
  restore commits `Restore part of unsaved work`, which names no ref, so the entry stays pending
  (Studio says the file stays in Unsaved work, to restore later for `nothing_to_keep`, and shows no
  "Restored" badge). A ref a restore keeps shows "Restored" only once `main` holds a
  restore commit for it; a restore that kept or refused all it held makes none (`committed:
  false`), so the entry stays pending until it is removed. Remove deletes a recovery ref for everyone
  (`POST /git/recovery/dismiss`). A restore of work the saved version already has answers
  `committed: false` and says there was nothing to restore. `notRestored` items carry a `reason`
  on both Desktop and the gateway: a file left out as an old chat upload (`attachment`) is named
  in a sentence of its own, apart
  from secret and ignored files, and a `kept` file is never named as refused. The section is
  hidden on servers without these routes.
- **Desktop**: History also counts files changed in the folder outside Studio and saves them as a
  version (`POST /git/sync`), naming files it kept on the computer and why.

The nav badge counts uncommitted changes on a space named Changes and, in History, unsaved-work entries that are
not restored yet. Each viewer sees one chat row the first time new
unsaved work appears (opening History counts as seeing it); it is not written into the
conversation. What a viewer has seen lives in the browser's storage, and in memory for the session
when the browser refuses storage.

## Local dev
- `pnpm stack:up` starts `git-shard-0`, `git-edge` and `origin-gateway` in Docker
  (`docker/docker-compose.runtime.yml`) by default (`GIT_CANONICAL=0` opts out), storing repos
  under `tmp/git-repos/` (`GIT_REPO_VOLUME`).
- Dev convenience: `git-shard` can auto-init and seed `<project_id>.git` on first access (`GIT_AUTO_INIT=1`).
- Run a single-tenant Origin (one space's checkout) in git mode by setting:
  - `ORIGIN_GIT_REMOTE_URL=http://git-edge:8080/<project_id>.git`
  - `ORIGIN_GIT_BRANCH=main`
- The Compose `origin-gateway` service is the multi-tenant Workspace Gateway
  (`ORIGIN_MULTI_TENANT=1`, `ORIGIN_GIT_REMOTE_BASE_URL=http://git-edge:8080`, no
  `ORIGIN_GIT_REMOTE_URL`). In its workspace root, `tmp/origin-gateway-workspaces/` by default
  (`ORIGIN_GATEWAY_WORKSPACE_VOLUME`), the gateway keeps `.git-cache/`. The local provider keeps
  runtime checkouts in `tmp/runtime-checkouts/<project_id>` (`DOCKER_REPO_HOST` overrides it; see
  [Local Development](Local-Dev.md#git-canonical-local-git-service)).

Why `<project_id>.git`?
- Instafy already keys everything by `project_id` internally (JWT claims, workspace paths, controller APIs). Using it as the repo name avoids a second identifier during v0.
- In the local dev harness, `scripts/run-e2e-dev.mjs` generates `SPACE_ID` into
  `$INSTAFY_ENV_DIR/docker/.env.local` (or the legacy in-checkout fallback when the variable
  is unset) so the controller/runtime/origin/git service all point at the same sandbox space.
  This is local-only state, not an external “global registry”.

## Self-hosted deployment sketch

- Run a small stateless `git-edge` pool behind an L7 load balancer and firewall.
- Run each stateful `git-shard` with a persistent volume mounted at
  `/var/lib/instafy-git`; expose shards only to the private service network.
- Keep routing deterministic per repository as described above.
- Run the Workspace Gateway with a persistent volume as its workspace root and an init as PID 1.
  Its mirror cache is disposable. See
  [docker/README.md](../docker/README.md#deployment-and-self-hosting).

## Backups

Back up `/var/lib/instafy-git/repos` with an encrypted, incremental tool such as restic. Keep
backup credentials in the deployment platform's secret store, retain multiple snapshots, and use
an offsite backend independent from the shard volume. Regularly restore one bare repository into
an isolated directory, clone it, and run `git fsck`; a backup without a tested restore path is not
durable storage.

## What we need to build next
- Controller-owned shard mapping + repo move tooling (hash-free growth).
- Blob/path limits + ignore policy enforcement (prevent “agent churn” becoming canonical).
- Push webhooks are in place; next step is optional batching/retry queue for guaranteed delivery.
- Production hardening: TLS, quotas, GC/pack tuning, backups/restore runbooks.
