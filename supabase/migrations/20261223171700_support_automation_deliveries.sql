set local lock_timeout = '5s';

-- One private, controller-written receipt for the transition from a
-- completed investigation to awaiting delivery. No report text or Git data.
create table public.support_automation_deliveries (
    submission_id uuid primary key references public.support_automation_events(id) on delete cascade,
    proof bytea not null check (octet_length(proof) = 32),
    linked_version timestamptz not null
);

alter table public.support_automation_deliveries enable row level security;
revoke all on public.support_automation_deliveries from public, anon, authenticated, service_role;
