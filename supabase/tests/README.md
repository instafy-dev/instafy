# Notification database simulation

Run from the repository root:

```sh
python3 scripts/test-durable-notifications.py
```

The runner requires local PostgreSQL binaries (`initdb`, `pg_ctl`, and `psql`). Set
`PG_BIN` to their directory when they are outside `PATH`. It creates an isolated
cluster in a temporary directory, listens only on its private Unix socket, applies
the entire public migration history, and removes the cluster when it finishes.
It never reads `DATABASE_URL`, configuration files, or deployment credentials.
First it applies `plain_postgres_bootstrap.sql`, which stands in for what the
migrations and the controller take from Supabase: the roles `anon`, `authenticated`
and `service_role`, Supabase's default grants to them on new objects in `public`,
`auth.uid()`, and the `auth.users` columns that the migrations, the controller and
its tests use. It does not simulate Supabase Auth. The controller's tests on a stock
server start from the same file; see
[Controller tests on plain PostgreSQL](../../docs/Testing.md#controller-tests-on-plain-postgresql).

The SQL fixtures cover source/outbox transaction rollback, the customer support
reply/read/resolve/reopen lifecycle, exact resolution transitions, all initial
event producers, quiet automation completions, payload privacy, category/channel
preferences, monotonic read/archive state, browser privilege isolation, project
and private-conversation revocation, endpoint account reassignment, and retained
APNs delivery audit after endpoint deletion. Conversation coverage includes
canonical human mentions, duplicate mention/participant recipients, sender
exclusion, malformed and oversized mention metadata, private and wrong-project
mention denial, muted delivery with durable inbox retention, and team automation
replies to existing participants without duplicating the owner's terminal alert.
The Python harness also runs
concurrent producers, concurrent support resolutions, concurrent `SKIP LOCKED`
claims, lease recovery, stale-token fencing, bounded retry exhaustion, and replay
of the notification migration without changing existing state.

The `automation_connections.sql` fixture checks two separate owners,
spaces and tasks. It rejects the wrong installation, repository or action,
a second live connection, an expired project and activity from before
enrollment. Replacing a revoked connection does not authorize an old event.
The proposal fixture checks API role isolation, an accepted metadata offer,
separate consent while paused, event ordering, exact target, lock state and
irreversible revocation. Revoking proposals preserves metadata access.
To exercise the owner API and completed Support checks with a simulated
provider, add `--controller-test automation_connections_` and
`--controller-test completed_proposal_` to the command above.

The same run also executes `org_credit_ledger_idempotency.sql`. It posts repeated
burn and credit keys, with and without `on conflict do nothing`, and checks that a
repeated key adds no ledger row and never moves the org balance. It also checks that
other keys, projects and orgs stay distinct (including one project's key reused under
another org) and that, like the partial unique index, a row without a project or
with a NULL or empty key is never deduplicated. The concurrent case runs in the
controller tests `credits::tests::concurrent_`, which need a fully migrated
`TEST_DATABASE_URL`.

`managed_ai_metering.sql` covers the managed-AI metering tables and the credit ledger's
balance guard: overdraft rows, credits into a negative balance, ordinary debits still refused
below zero, duplicate idempotency keys skipped without moving the balance, NULL-project keys,
admission uniqueness, cascades, an index behind every foreign key of the metering tables, and
browser-role privileges. The harness then posts one ledger key from 16 concurrent sessions and
requires a single debit. The controller suite runs the same file inside a rolled-back
transaction (`tests_ai_metering_schema`).

The run also executes `reserved_managed_credential_id.sql`. It checks that
`user_credentials_id_not_reserved` exists and, as migrated, is not validated: it ships
`NOT VALID`, and validating it is left to a later migration. As the table owner, the
way the controller writes credentials, it checks that ordinary credential rows still
insert and update and that the managed credential id is refused by the check on
insert, upsert and renumbering. For reference when the check is validated, it also shows, for a row stored under
that id before the check existed, that revoking it or clearing its default flag is
refused and VALIDATE fails, and that deleting the row (which clears agent references
to it) lets the check validate. The fixture runs in one transaction and rolls back.

It also executes `agent_credential_owner.sql`. As the signed-in role and as the table
owner, it checks that `user_agents_credential_owner` refuses an agent pinned to a
credential its owner does not hold, on insert, on update and when the agent moves to
another user, while owners still pin, switch and clear their own credentials and
deleting a credential still clears pins to it. It also rolls back.

`user_credential_client_writes.sql` checks that only the controller writes credential
rows; the controller suite runs it too (`tests_user_credential_policies`). It checks
every grant to the browser roles on the table and its columns, and every write privilege
they hold through a role. Then, as the signed-in owner, it reads a credential but cannot
insert one, change one (its endpoint metadata or its revocation) or delete one: first
with the privileges as migrated, then with the writes granted back, where the
select-only `user credentials self` policy refuses them on its own. It rolls back.

`deleted_space_access.sql` checks that a deleted space (`projects.status = 'deleted'`) is hidden
from direct Supabase reads. As the signed-in role, through the row-level security policies, the
space's owner, a member and a team member read the space and its environments, conversations,
messages, prompts, runs, build runs, jobs, and their own automations, context cards, queued sends
and stashes while it is live, and none of them once it is deleted, while the team's other live
space stays readable. The author of a prompt outside any chat reads it without access to the space
while the space is live, but not once it is deleted, and still reads their prompt in no space.
`has_project_access` and `has_conversation_access` refuse the deleted space, its onboarding AI
choice reads as unsettled and cannot be settled, and nobody may change its picture. The service
role still reads every row. It also rolls back.

`support_automation_route_retirement.sql` checks that a disabled route
still reserves its reporter. Explicit retirement requires a paused, drained
destination, preserves the old binding and events, and allows a new disabled
route for the same reporter. Account deletion still clears both references.
The fixture rolls back.

The cluster has no Supabase Storage, so the replay also proves that
`20261003120000_chat_attachments.sql` succeeds without it and only reports a notice. The
run then installs `storage_stub.sql`, the buckets and objects columns the Storage policies
read, and reruns that migration twice, as an install that adds Storage later does.
`chat_attachments.sql` then checks the private `chat-attachments` bucket, inside a transaction
the run rolls back. It acts as the signed-in and anonymous roles, through the `storage.objects`
row-level security policies, and checks these rules:

- `<projectId>/<conversationId>/<uuid>.<ext>` objects are read and listed by whoever reads the
  conversation's messages (`has_conversation_access`). That is any member of a live space for a
  public conversation, and only the creator and participants for a private one.
- A member of the space who is not in a private conversation neither reads, lists nor uploads
  there, even when they know a name. A participant who is no longer a member of the space reads
  nothing.
- Only those readers who also write to the space upload: its owner, and owners, admins and
  builders of the space or its team.
- Non-members, a deleted space and anon are refused.
- These names are refused: a free-form name, another extension, anything after the extension,
  a name without a conversation, a malformed id, any spelling of an id other than the canonical
  one (upper case and moved hyphens included, for ids of a real space and conversation), and a
  conversation that is missing or belongs to another space.
- Nobody updates or upserts an object.
- An uploader deletes only their own objects, and only while they can still write to the space
  and read the conversation.

The controller test `chat_attachment_sql_fixture_passes_on_storage` runs the same file against
Storage's own schema on the local stack, so CI checks the policies against the real table. There
the fixture lists folders through Storage's own `storage.search`. The stub has no such function,
so in this harness it derives them from the objects the caller can read.

To also run the real controller HTTP and mocked transport tests against a clean,
fully migrated database in that same disposable cluster:

```sh
python3 scripts/test-durable-notifications.py \
  --controller-test notification
```

This optional mode opens a temporary loopback-only TCP listener for the Rust
PostgreSQL driver and builds/runs the selected tests with `cargo test`. The test
database is cloned before the SQL fixtures run, so the worker cannot consume
simulation jobs from another test. Repeat `--controller-test` to select another
test filter. Missing dependencies or failed migrations/tests produce a failure,
not a skipped success.

These are automated database and transport simulations. They do not verify
physical devices, browser push permissions, or deployed VAPID/APNs credentials.
