-- Which agents get a space's secret, by the name they are called with.
-- Controller-only: no client reads it. Controllers before this migration made
-- the table at run time, so one that already exists has this shape and is kept.
set local lock_timeout = '5s';

create table if not exists public.project_secret_agent_handle_grants (
  secret_id uuid not null references public.project_secrets(id) on delete cascade,
  agent_handle text not null,
  created_at timestamptz not null default now(),
  primary key (secret_id, agent_handle)
);

alter table public.project_secret_agent_handle_grants enable row level security;
revoke all privileges on table public.project_secret_agent_handle_grants
  from public, anon, authenticated;
