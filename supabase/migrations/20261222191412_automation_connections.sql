set local lock_timeout = '5s';

-- Controller only. A connection is an owner-approved binding to a verified
-- installation, not an access token or a user-editable integration label.
create table public.automation_connections (
    id uuid primary key default gen_random_uuid(),
    automation_id uuid not null references public.automations(id) on delete cascade,
    owner_id uuid not null,
    project_id uuid not null,
    action text not null check (action = 'github.repository.metadata.read'),
    app_id bigint not null check (app_id > 0),
    installation_id bigint not null check (installation_id > 0),
    account_id bigint not null check (account_id > 0),
    repository_id bigint not null check (repository_id > 0),
    granted_at timestamptz not null default clock_timestamp(),
    revoked_at timestamptz
);

create index automation_connections_by_automation on public.automation_connections(automation_id);
create unique index automation_connections_active
    on public.automation_connections(automation_id, action) where revoked_at is null;
alter table public.automation_connections enable row level security;
revoke all on public.automation_connections from public, anon, authenticated, service_role;

-- Verify provider evidence and consent independently before inserting.
-- Replacement means a new connection. Revocation can never be undone.
create function public.guard_automation_connection() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
    if tg_op = 'INSERT' then
        if new.revoked_at is not null or not exists (
            select from public.automations a join public.projects p on p.id=a.project_id
             where a.id=new.automation_id and a.user_id=new.owner_id and p.id=new.project_id
               and p.owner_user_id=a.user_id and p.status='active' and a.status='paused'
               and (p.expires_at is null or p.expires_at>clock_timestamp())
               and a.mode='prompt' and a.result_visibility='private'
             for share of a,p skip locked
        ) then
            raise check_violation using message = 'connection requires a paused private owner automation';
        end if;
        new.granted_at := clock_timestamp();
    else
        if old.revoked_at is not null or new.revoked_at is null
           or (to_jsonb(old) - 'revoked_at') <> (to_jsonb(new) - 'revoked_at') then
            raise check_violation using message = 'connection permits only revocation';
        end if;
        new.revoked_at := clock_timestamp();
    end if;
    return new;
end $$;
revoke all on function public.guard_automation_connection() from public, anon, authenticated, service_role;

create trigger guard_automation_connection before insert or update on public.automation_connections
    for each row execute function public.guard_automation_connection();

-- Check an independently identified event against the *current* binding in
-- the transaction that admits an action. A concurrent change denies admission.
-- This predicate does not authenticate a caller, a provider or an event.
create function public.automation_connection_current(
    connection_id uuid, actor_id uuid, space_id uuid, task_id uuid, capability text,
    expected_app bigint, installation bigint, account bigint, repository bigint, event_at timestamptz
) returns boolean language plpgsql volatile security invoker set search_path = pg_catalog, pg_temp as $$
begin
    return exists (
        select from public.automation_connections c
        join public.automations a on a.id=c.automation_id and a.project_id=c.project_id and a.user_id=c.owner_id
        join public.projects p on p.id=c.project_id and p.owner_user_id=c.owner_id
        where c.id=connection_id and c.owner_id=actor_id and c.project_id=space_id
          and c.automation_id=task_id and c.action=capability and c.app_id=expected_app
          and c.installation_id=installation and c.account_id=account and c.repository_id=repository
          and c.revoked_at is null and c.granted_at<event_at and event_at<=clock_timestamp()
          and a.status='active' and a.mode='prompt' and a.result_visibility='private'
          and p.status='active' and (p.expires_at is null or p.expires_at>clock_timestamp())
        for share of c,a,p skip locked
    );
end $$;
revoke all on function public.automation_connection_current(
    uuid,uuid,uuid,uuid,text,bigint,bigint,bigint,bigint,timestamptz
) from public, anon, authenticated, service_role;
