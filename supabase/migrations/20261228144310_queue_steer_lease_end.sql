-- A steer recorded the user's words in the transcript. The corresponding
-- queue entry is 'recorded' too, so no queue worker can dispatch it again.
-- Return the original to its owner for review on rejection. This must also
-- run for rejections by reject_agent_job_inputs_on_lease_end, where there
-- need not be a controller process to do the recovery.
create function public.reconcile_queued_steer()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
    -- A runtime can acknowledge a claimed input just after the job ended.
    -- Only reconcile the unchanged claim from the same transaction. An edit
    -- or an explicit retry has already cleared or replaced dispatched_at.
    update public.conversation_send_queue
       set status = case when new.status = 'applied' then 'recorded' else 'failed' end,
           error_message = case when new.status = 'rejected'
               then 'Steer not confirmed. Review the chat before retrying.' end,
           updated_at = now()
     where id = (new.request #>> '{sourceQueue,entryId}')::uuid
       and project_id = new.project_id
       and conversation_id = new.conversation_id
       and user_id = new.created_by
       and dispatched_at = new.created_at
       and status = case when new.status = 'applied' then 'failed' else 'recorded' end;
    return new;
end;
$$;

revoke all on function public.reconcile_queued_steer() from public, anon, authenticated;

create trigger reconcile_queued_steer
    after update of status on public.agent_job_inputs
    for each row
    when (new.request ? 'sourceQueue' and
          (new.status = 'rejected' or (old.status = 'rejected' and new.status = 'applied')))
    execute function public.reconcile_queued_steer();
