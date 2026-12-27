set local lock_timeout = '5s';

-- Only the controller can grant access. Being a member of both projects,
-- even as a team admin, never creates a connection.
create table public.space_connections (
    id uuid primary key default gen_random_uuid(),
    owner_user_id uuid not null references auth.users(id) on delete cascade,
    source_project_id uuid not null references public.projects(id) on delete cascade,
    target_project_id uuid not null references public.projects(id) on delete cascade,
    include_reviews boolean not null default false,
    created_at timestamptz not null default clock_timestamp(),
    revoked_at timestamptz,
    check (source_project_id <> target_project_id)
);

alter table public.space_connections enable row level security;
revoke all on public.space_connections from public, anon, authenticated, service_role;
create unique index space_connections_active_pair
    on public.space_connections(source_project_id, target_project_id) where revoked_at is null;
create index space_connections_target on public.space_connections(target_project_id);
create index space_connections_source on public.space_connections(source_project_id);
create index space_connections_owner on public.space_connections(owner_user_id);

-- Do not restore an old grant if a transferred or retired space comes back.
create function public.revoke_moved_space_connections() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
    update public.space_connections set revoked_at = clock_timestamp()
    where revoked_at is null and (source_project_id = old.id or target_project_id = old.id);
    return new;
end;
$$;
revoke all on function public.revoke_moved_space_connections() from public, anon, authenticated, service_role;
create trigger revoke_moved_space_connections
after update of owner_user_id, org_id, project_type, status, expires_at on public.projects
for each row when (
    old.owner_user_id is distinct from new.owner_user_id
    or old.org_id is distinct from new.org_id
    or old.project_type is distinct from new.project_type
    or new.status <> 'active'
    or old.expires_at <= clock_timestamp()
    or new.expires_at <= clock_timestamp()
) execute function public.revoke_moved_space_connections();
