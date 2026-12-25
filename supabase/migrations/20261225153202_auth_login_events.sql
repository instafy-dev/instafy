-- What happened to sign-ins through GitHub and Google, for operators. An event
-- comes from a person who is not signed in yet. Controller-only: no client
-- reads it. Controllers before this migration made the table at run time, so
-- one that already exists has this shape and is kept.
set local lock_timeout = '5s';

create table if not exists public.auth_login_events (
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

-- Before the indexes: this takes the strongest lock first, so that a reader
-- that goes on to write does not wait for this migration while it waits for
-- the reader.
alter table public.auth_login_events enable row level security;
revoke all privileges on table public.auth_login_events from public, anon, authenticated;

create index if not exists auth_login_events_occurred_at_idx
  on public.auth_login_events (occurred_at desc);
create index if not exists auth_login_events_attempt_id_idx
  on public.auth_login_events (attempt_id, occurred_at desc);
create index if not exists auth_login_events_kind_idx
  on public.auth_login_events (kind, occurred_at desc);
