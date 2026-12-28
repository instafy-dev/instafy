set local lock_timeout = '5s';

-- Only the controller records a successful read. Never copy excerpts, chat
-- IDs or connection management IDs into the agent's job payload.
create table public.space_review_briefings (
    job_id uuid not null references public.agent_jobs(id) on delete cascade,
    lease_attempt integer not null check (lease_attempt > 0),
    connection_ids uuid[] not null,
    checked_at timestamptz not null default clock_timestamp(),
    primary key (job_id, lease_attempt)
);
alter table public.space_review_briefings enable row level security;
revoke all on public.space_review_briefings from public, anon, authenticated, service_role;
