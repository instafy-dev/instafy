-- A successful quiet run can defer its own next check within the owner's limit.
-- The launch grant is invalidated on edit and replaced at the following launch.
alter table public.automations
  add column max_skipped_runs integer not null default 0,
  add column deferrable_job_id uuid,
  add constraint automations_skip_limit check (
    max_skipped_runs between 0 and 7
    and (max_skipped_runs = 0 or (
      mode = 'prompt' and result_visibility = 'private' and silent_when_nothing_to_report
      and schedule_kind in ('hourly', 'weekly')
    ))
  );
