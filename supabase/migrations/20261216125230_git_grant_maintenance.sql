set local lock_timeout = '5s';

-- One shared switch for all Git grant issuers. A pause belongs to one
-- maintenance operation and survives operator or controller restarts.
create table public.git_grant_maintenance (
    singleton boolean primary key default true check (singleton),
    hold_id uuid
);

insert into public.git_grant_maintenance default values;

alter table public.git_grant_maintenance enable row level security;
revoke all on public.git_grant_maintenance from public, anon, authenticated, service_role;
grant select on public.git_grant_maintenance to service_role;
