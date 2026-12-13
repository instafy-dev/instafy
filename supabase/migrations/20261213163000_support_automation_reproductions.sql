set local lock_timeout = '5s';

-- Only the reporter's separate, opt-in steps. Keep the queue metadata-only.
-- Deleting the originating case or route also removes this projection.
create table public.support_automation_reproductions (
    submission_id uuid primary key references public.support_automation_events(id) on delete cascade,
    steps text not null check (octet_length(steps) between 1 and 2048 and btrim(steps) <> '')
);

alter table public.support_automation_reproductions enable row level security;
revoke all on public.support_automation_reproductions from public, anon, authenticated;
