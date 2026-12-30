set local lock_timeout = '5s';

-- The controller enforces the space owner's choice. A space without a row
-- still permits Instafy AI, subject to the controller's deployment settings.
create table public.project_ai_policies (
    project_id uuid primary key references public.projects(id) on delete cascade,
    allow_managed_ai boolean not null default true
);

alter table public.project_ai_policies enable row level security;
revoke all on public.project_ai_policies from public, anon, authenticated, service_role;
-- A controller running without schema ownership reads and upserts policies.
-- Only deleting the parent project needs to remove a policy.
grant select, insert, update on public.project_ai_policies to service_role;
