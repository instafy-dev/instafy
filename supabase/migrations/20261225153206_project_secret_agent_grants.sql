-- Which agents get a space's secret, by the agent. Controller-only: no client
-- reads it. Controllers before this migration made the table at run time, so
-- one that already exists has this shape and is kept.
set local lock_timeout = '5s';

create table if not exists public.project_secret_agent_grants (
  secret_id uuid not null references public.project_secrets(id) on delete cascade,
  agent_id uuid not null references public.user_agents(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (secret_id, agent_id)
);

alter table public.project_secret_agent_grants enable row level security;
revoke all privileges on table public.project_secret_agent_grants from public, anon, authenticated;
