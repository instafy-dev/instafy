set local lock_timeout = '5s';

-- Only a trusted server provisioner may record fresh provider evidence.
-- Keep it separate from project metadata, tokens and owner-supplied input.
create table public.automation_connection_offers (
    id uuid primary key default gen_random_uuid(),
    automation_id uuid not null references public.automations(id) on delete cascade,
    owner_id uuid not null,
    project_id uuid not null,
    action text not null check (action = 'github.repository.metadata.read'),
    app_id bigint not null check (app_id > 0),
    installation_id bigint not null check (installation_id > 0),
    account_id bigint not null check (account_id > 0),
    repository_id bigint not null check (repository_id > 0),
    verified_at timestamptz not null default clock_timestamp(),
    expires_at timestamptz not null default clock_timestamp() + interval '10 minutes',
    revoked_at timestamptz,
    connection_id uuid unique references public.automation_connections(id) on delete cascade,
    check (isfinite(verified_at) and expires_at > verified_at
           and expires_at <= verified_at + interval '15 minutes'),
    check (revoked_at is null or connection_id is null)
);

create index automation_offers_by_automation on public.automation_connection_offers(automation_id);
alter table public.automation_connection_offers enable row level security;
revoke all on public.automation_connection_offers from public, anon, authenticated, service_role;

-- An offer's identity and expiry stay fixed between preview and consent. The
-- only transitions are withdrawal and consumption by the exact fresh grant.
create function public.guard_automation_connection_offer() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
    if tg_op = 'INSERT' then
        if new.revoked_at is not null or new.connection_id is not null
           or new.verified_at > clock_timestamp() or not exists (
              select from public.automations a join public.projects p on p.id=a.project_id
               where a.id=new.automation_id and a.user_id=new.owner_id and p.id=new.project_id
                 and p.owner_user_id=a.user_id and p.status='active' and a.status='paused'
                 and (p.expires_at is null or p.expires_at>clock_timestamp())
                 and a.mode='prompt' and a.result_visibility='private'
               for share of a,p skip locked
           ) then
            raise check_violation using message = 'invalid automation connection offer';
        end if;
        -- Retirement needs a conflicting lock on this same automation.
        -- Read its latest state after acquiring the automation lock.
        if exists (select from public.support_automation_routes r
                   where r.automation_id=new.automation_id and r.retired_at is not null) then
            raise check_violation using message = 'retired automation connection offer';
        end if;
    elsif old.revoked_at is not null or old.connection_id is not null
       or (to_jsonb(old) - 'revoked_at' - 'connection_id') <> (to_jsonb(new) - 'revoked_at' - 'connection_id') then
        raise check_violation using message = 'automation connection offer is immutable';
    elsif new.revoked_at is not null then
        new.revoked_at := clock_timestamp();
    elsif old.expires_at <= clock_timestamp() or not exists (
        select from public.automation_connections c
         where c.id=new.connection_id and c.revoked_at is null and c.granted_at>=old.verified_at
           and c.automation_id=old.automation_id and c.owner_id=old.owner_id and c.project_id=old.project_id
           and c.action=old.action and c.app_id=old.app_id and c.installation_id=old.installation_id
           and c.account_id=old.account_id and c.repository_id=old.repository_id
         for share of c skip locked
    ) then
        raise check_violation using message = 'invalid automation connection receipt';
    end if;
    return new;
end $$;

revoke all on function public.guard_automation_connection_offer() from public, anon, authenticated, service_role;
create trigger guard_automation_connection_offer before insert or update on public.automation_connection_offers
    for each row execute function public.guard_automation_connection_offer();
