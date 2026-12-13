set local lock_timeout = '5s';

-- Controller-managed opt-in. No backfill, wildcard users, default destination,
-- or direct access from the reporter's space. NULL means a report with no space.
create table public.support_automation_routes (
    id uuid primary key default gen_random_uuid(),
    -- A deleted reporter leaves the destination reserved and unable to match.
    reporter_id uuid unique references auth.users(id) on delete set null,
    source_project_id uuid,
    automation_id uuid not null unique references public.automations(id) on delete cascade,
    owner_id uuid not null,
    project_id uuid not null,
    conversation_id uuid not null unique,
    enabled boolean not null default false,
    check (reporter_id <> owner_id),
    check (source_project_id is distinct from project_id)
);

alter table public.support_automation_routes enable row level security;
revoke all on public.support_automation_routes from public, anon, authenticated;
