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

-- Store the immutable source identity and timestamp, never message text, files
-- or credentials. A run is recorded in the same transaction as job creation.
create table public.support_automation_events (
    id uuid primary key default gen_random_uuid(),
    route_id uuid not null references public.support_automation_routes(id) on delete cascade,
    report_id uuid not null references public.bug_reports(id) on delete cascade,
    kind text not null check (kind in ('submitted', 'follow_up', 'reopened')),
    source_id uuid not null,
    activity_at timestamptz not null,
    superseded boolean not null default false,
    run_id uuid unique,
    job_id uuid unique,
    claim_action text check (claim_action in ('investigate', 'reconcile')),
    claimed_at timestamptz,
    claimed_version timestamptz,
    check ((run_id is null) = (job_id is null)),
    check ((claim_action is null and claimed_at is null and claimed_version is null)
        or (claim_action is not null and claimed_at is not null and claimed_version is not null and job_id is not null)),
    unique (route_id, source_id),
    check ((kind = 'submitted') = (report_id = source_id))
);

create index support_automation_events_pending
    on public.support_automation_events (route_id, activity_at, id) where run_id is null and not superseded;
create index support_automation_events_report
    on public.support_automation_events (report_id);

alter table public.support_automation_routes enable row level security;
alter table public.support_automation_events enable row level security;
revoke all on public.support_automation_routes, public.support_automation_events
    from public, anon, authenticated;
