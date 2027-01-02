-- An opted-in wait can pause itself through the existing per-launch grant.
alter table public.automations
  add column stop_when_resolved boolean not null default false,
  add constraint automations_stop_when_resolved check (
    not stop_when_resolved or (
      mode = 'prompt' and result_visibility = 'private' and silent_when_nothing_to_report
      and schedule_kind in ('hourly', 'weekly')
    )
  );
