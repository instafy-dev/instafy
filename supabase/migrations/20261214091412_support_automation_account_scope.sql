set local lock_timeout = '5s';

-- A missing source with the default scope still means reports filed without a space.
-- Only a trusted administrator may broaden a route for its one existing reporter.
alter table public.support_automation_routes
    add column all_source_projects boolean not null default false,
    add constraint support_automation_routes_source_scope
        check (not all_source_projects or source_project_id is null);
