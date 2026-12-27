-- Five tables as controllers before 20261225153200 made them at run time: the
-- DDL of ensure_runtime_signing_keys_table, ensure_auth_login_event_tables and
-- create_secret_tables, verbatim.
-- scripts/test-supabase-migrations-empty-db.mjs runs it before that migration,
-- so the migrations meet the tables as production has them.

create table if not exists runtime_signing_keys (
  key_id text primary key,
  x text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table runtime_signing_keys enable row level security;
revoke all privileges on table runtime_signing_keys from anon, authenticated;

create table if not exists auth_login_events (
    event_id text primary key,
    kind text not null,
    level text not null check (level in ('info', 'warning', 'error')),
    message text,
    provider text,
    attempt_id text,
    platform text,
    anonymous boolean not null default false,
    occurred_at timestamptz not null,
    metadata jsonb not null default '{}'::jsonb,
    created_at timestamptz not null default now()
);

create index if not exists auth_login_events_occurred_at_idx
    on auth_login_events (occurred_at desc);
create index if not exists auth_login_events_attempt_id_idx
    on auth_login_events (attempt_id, occurred_at desc);
create index if not exists auth_login_events_kind_idx
    on auth_login_events (kind, occurred_at desc);

alter table auth_login_events enable row level security;
revoke all privileges on table auth_login_events from anon, authenticated;

create table if not exists project_secrets (
  id uuid primary key,
  project_id uuid not null,
  user_id uuid not null,
  name text not null,
  description text,
  nonce_b64 text not null,
  ciphertext_b64 text not null,
  last_used_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Acquire the strongest relation lock before CREATE INDEX's weaker
-- lock, so concurrent readers can finish writing without an upgrade cycle.
alter table project_secrets enable row level security;
revoke all privileges on table project_secrets from anon, authenticated;

create unique index if not exists project_secrets_unique
  on project_secrets (project_id, user_id, name)
  where revoked_at is null;

create unique index if not exists project_secrets_unique_project
  on project_secrets (project_id, name)
  where revoked_at is null;

create table if not exists project_secret_agent_grants (
  secret_id uuid not null references project_secrets(id) on delete cascade,
  agent_id uuid not null references user_agents(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (secret_id, agent_id)
);

alter table project_secret_agent_grants enable row level security;
revoke all privileges on table project_secret_agent_grants from anon, authenticated;

create table if not exists project_secret_agent_handle_grants (
  secret_id uuid not null references project_secrets(id) on delete cascade,
  agent_handle text not null,
  created_at timestamptz not null default now(),
  primary key (secret_id, agent_handle)
);

alter table project_secret_agent_handle_grants enable row level security;
revoke all privileges on table project_secret_agent_handle_grants from anon, authenticated;
