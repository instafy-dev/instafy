set local lock_timeout = '5s';

-- A separate decision on one immutable, accepted metadata binding. Revoking
-- the parent stops both actions. A replacement never inherits this decision.
create table public.automation_proposal_permissions (
    id uuid primary key default gen_random_uuid(),
    connection_id uuid not null unique references public.automation_connections(id) on delete cascade,
    granted_at timestamptz not null default clock_timestamp(),
    revoked_at timestamptz
);
alter table public.automation_proposal_permissions enable row level security;
revoke all on public.automation_proposal_permissions from public, anon, authenticated, service_role;

create function public.guard_automation_proposal_permission() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
    if tg_op='INSERT' then
        if new.revoked_at is not null or not exists (
            select from public.automation_connections c
            join public.automation_connection_offers o on o.connection_id=c.id
            join public.automations a on a.id=c.automation_id and a.user_id=c.owner_id and a.project_id=c.project_id
            join public.projects p on p.id=c.project_id and p.owner_user_id=c.owner_id
            where c.id=new.connection_id and c.revoked_at is null and c.action='github.repository.metadata.read'
              and a.status='paused' and a.locked_until is null and a.mode='prompt' and a.result_visibility='private'
              and p.status='active' and (p.expires_at is null or p.expires_at>clock_timestamp())
              and not exists (select from public.support_automation_routes r
                              where r.automation_id=a.id and r.retired_at is not null)
            for share of c,o,a,p skip locked
        ) then
            raise check_violation using message = 'proposal permission needs an accepted connection and paused private automation';
        end if;
        new.granted_at := clock_timestamp();
    else
        if old.revoked_at is not null or new.revoked_at is null
           or (to_jsonb(old) - 'revoked_at') <> (to_jsonb(new) - 'revoked_at') then
            raise check_violation using message = 'proposal permission permits only revocation';
        end if;
        new.revoked_at := clock_timestamp();
    end if;
    return new;
end $$;
revoke all on function public.guard_automation_proposal_permission() from public, anon, authenticated, service_role;
create trigger guard_automation_proposal_permission before insert or update on public.automation_proposal_permissions
    for each row execute function public.guard_automation_proposal_permission();

-- Used only in the transaction checking the completed work. The caller must
-- independently prove the event time, provider, assignment and proposal.
-- Ordinary active connection checks retain their original semantics.
create function public.automation_proposal_permission_current(
    permission_id uuid, binding_id uuid, actor_id uuid, space_id uuid, task_id uuid,
    expected_app bigint, installation bigint, account bigint, repository bigint, event_at timestamptz
) returns boolean language plpgsql volatile security invoker set search_path = pg_catalog, pg_temp as $$
begin
    return exists (
        select from public.automation_proposal_permissions g
        join public.automation_connections c on c.id=g.connection_id
        join public.automation_connection_offers o on o.connection_id=c.id
        join public.automations a on a.id=c.automation_id and a.user_id=c.owner_id and a.project_id=c.project_id
        join public.projects p on p.id=c.project_id and p.owner_user_id=c.owner_id
        where g.id=permission_id and c.id=binding_id and c.owner_id=actor_id and c.project_id=space_id
          and c.automation_id=task_id and c.action='github.repository.metadata.read'
          and c.app_id=expected_app and c.installation_id=installation
          and c.account_id=account and c.repository_id=repository
          and g.revoked_at is null and c.revoked_at is null
          and c.granted_at<=g.granted_at and g.granted_at<event_at and event_at<=clock_timestamp()
          and a.status='paused' and a.locked_until is null and a.mode='prompt' and a.result_visibility='private'
          and p.status='active' and (p.expires_at is null or p.expires_at>clock_timestamp())
          and not exists (select from public.support_automation_routes r
                          where r.automation_id=a.id and r.retired_at is not null)
        for share of g,c,o,a,p skip locked
    );
end $$;
revoke all on function public.automation_proposal_permission_current(
    uuid,uuid,uuid,uuid,uuid,bigint,bigint,bigint,bigint,timestamptz
) from public, anon, authenticated, service_role;
