set local lock_timeout = '5s';

-- Disabling intake still reserves the reporter. Explicit retirement releases
-- only that slot, keeping the old destination, policy and event history intact.
alter table public.support_automation_routes
    add column retired_at timestamptz,
    add constraint support_automation_routes_retired_disabled
        check (retired_at is null or not enabled);
-- Keep every reporter indexed for intake and account deletion. NULL second
-- keys are distinct, so only unretired routes compete for the same reporter.
create unique index support_automation_routes_current_reporter
    on public.support_automation_routes (reporter_id, (case when retired_at is null then true end));
alter table public.support_automation_routes drop constraint support_automation_routes_reporter_id_key;

create function public.guard_support_route_retirement() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp set row_security = off as $$
begin
    if tg_op = 'INSERT' then
        if new.retired_at is not null then
            raise check_violation using message = 'a new support route cannot be retired';
        end if;
    elsif old.retired_at is not null then
        -- Preserve ON DELETE SET NULL when the reporter account is deleted.
        if new is distinct from old and not (
            new.reporter_id is null and old.reporter_id is not null
            and to_jsonb(new) - 'reporter_id' = to_jsonb(old) - 'reporter_id'
            and not exists (select from auth.users where id = old.reporter_id)
        ) then
            raise check_violation using message = 'retired support routes cannot be changed';
        end if;
    elsif new.retired_at is not null then
        if old.enabled or to_jsonb(new) - 'retired_at' <> to_jsonb(old) - 'retired_at' then
            raise check_violation using message = 'retire only an unchanged disabled support route';
        end if;
        perform 1 from public.automations a
         where a.id = old.automation_id and a.user_id = old.owner_id
           and a.project_id = old.project_id and a.conversation_id = old.conversation_id
           and a.status = 'paused' and a.locked_until is null
           and not exists (select from public.agent_jobs j
                            where j.conversation_id = a.conversation_id and j.status in ('queued','leased'))
         for update of a nowait;
        if not found then
            raise check_violation using message = 'pause and drain the support automation before retirement';
        end if;
        new.retired_at := clock_timestamp();
    end if;
    return new;
end $$;

revoke all on function public.guard_support_route_retirement() from public, anon, authenticated, service_role;
create trigger support_automation_route_retirement
    before insert or update on public.support_automation_routes
    for each row execute function public.guard_support_route_retirement();
