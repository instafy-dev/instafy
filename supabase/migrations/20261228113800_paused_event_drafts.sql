-- A draft can hold an owner's instructions and receive connection offers.
-- It has no runnable schedule, job, conversation or verified event source.
set local lock_timeout = '5s';

-- Preserve the existing cadence rules from 20260000000029 unchanged.
alter table public.automations
  drop constraint automations_schedule_kind_check,
  drop constraint automations_schedule_fields,
  add constraint automations_schedule_kind_check
    check (schedule_kind in ('hourly', 'weekly', 'once', 'event')),
  add constraint automations_schedule_fields check (
    (
      schedule_kind = 'hourly'
      and interval_hours is not null
      and interval_hours >= 1
      and by_hour is null
      and by_minute is null
      and run_at is null
    )
    or (
      schedule_kind = 'weekly'
      and interval_hours is null
      and by_hour is not null
      and by_hour >= 0
      and by_hour <= 23
      and by_minute is not null
      and by_minute >= 0
      and by_minute <= 59
      and coalesce(array_length(by_day, 1), 0) >= 1
      and run_at is null
    )
    or (
      schedule_kind = 'once'
      and interval_hours is null
      and by_hour is null
      and by_minute is null
      and coalesce(array_length(by_day, 1), 0) = 0
      and run_at is not null
    )
    or (
      schedule_kind = 'event'
      and mode = 'prompt' and result_visibility = 'private' and status = 'paused'
      and metadata = '{}'::jsonb and conversation_id is null
      and runtime_mode = 'auto' and runtime_provider is null
      and interval_hours is null and cardinality(by_day) = 0
      and by_hour is null and by_minute is null and run_at is null
      and next_run_at is null and last_run_at is null and locked_until is null
    )
  );

-- Older editors can send an hourly schedule for a kind they don't recognize.
-- A check on the new row alone cannot distinguish this from a normal schedule.
create function public.guard_event_draft_kind() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise check_violation using message = 'Event drafts and scheduled automations cannot be converted into one another';
end;
$$;
revoke all on function public.guard_event_draft_kind() from public, anon, authenticated;

create trigger guard_event_draft_kind
  before update of schedule_kind on public.automations
  for each row when ((old.schedule_kind = 'event') <> (new.schedule_kind = 'event'))
  execute function public.guard_event_draft_kind();

-- The existing self-read policy still admits a former owner who stays a
-- builder. Match the controller for drafts without widening other access.
create policy "event drafts require current space ownership"
  on public.automations as restrictive for select to authenticated
  using (
    schedule_kind <> 'event' or (
      user_id = auth.uid() and exists (
        select 1 from public.projects p
        where p.id = automations.project_id and p.owner_user_id = auth.uid()
      )
    )
  );
