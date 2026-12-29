set local lock_timeout = '5s';

-- A private, ordinary customer project with its own billing boundary. The
-- project survives replacing the default chat. Existing team conversations
-- and space connections stay in their original projects.
create table public.home_spaces (
    user_id uuid primary key references auth.users(id) on delete cascade,
    project_id uuid not null unique references public.projects(id) on delete cascade,
    org_id uuid not null unique references public.organizations(id) on delete cascade
);
alter table public.home_spaces enable row level security;
revoke all on public.home_spaces from public, anon, authenticated, service_role;

-- A mixed-version controller or another membership writer must not turn a
-- personal space into a team. Neither membership table accepts a guest.
create function public.guard_home_membership() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
    owner_id uuid;
begin
    if tg_table_name = 'org_memberships' then
        select user_id into owner_id from public.home_spaces where org_id = new.org_id;
    else
        select user_id into owner_id from public.home_spaces where project_id = new.project_id;
    end if;
    if owner_id is not null and new.user_id is distinct from owner_id then
        raise exception 'Home is private to its owner' using errcode = '42501';
    end if;
    return new;
end;
$$;
revoke all on function public.guard_home_membership() from public, anon, authenticated, service_role;
create trigger guard_home_org_membership before insert or update of org_id, user_id
    on public.org_memberships for each row execute function public.guard_home_membership();
create trigger guard_home_project_membership before insert or update of project_id, user_id
    on public.project_memberships for each row execute function public.guard_home_membership();
