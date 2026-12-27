set local lock_timeout = '5s';

-- An automation that notifies only when there is something to report
-- (docs/Automations.md) tells its owner of a successful run once its agent has
-- answered with something. A run that ends on the decline word is quiet, also
-- when the agent worked before it: these are no answer, as agent.complete reads
-- them (runtime-controller agent::run_has_answered):
-- - its words along the way ("I'll check the versions first."), which both
--   engines post with the item phase `commentary`;
-- - its to-do list and the other steps the list below had left out;
-- - a message kept out of the transcript (presentation.hidden, at the top level
--   or under details), as is the line that ends a quiet run in its thread.
-- Everything else is unchanged from 20260906120000_durable_notifications.sql.
create or replace function public.notification_run_terminal()
returns trigger language plpgsql set search_path = public, pg_temp as $$
declare automation_row record; recipients uuid[]; event_type text; is_silent boolean;
begin
  if new.status not in ('success','failed') or old.status=new.status or new.project_id is null then return new; end if;
  -- Ignore a terminal intermediate update undone later in this transaction.
  if not exists(select 1 from public.runs r where r.id=new.id and r.status=new.status) then return new; end if;
  select a.* into automation_row from public.automations a
    where a.conversation_id=new.conversation_id and a.project_id=new.project_id order by a.created_at limit 1;
  if found then
    if new.status='success' then
      select exists(select 1 from public.agent_jobs j where j.run_id=new.id and j.parent_job_id is null
        and j.outcome='succeeded' and j.error_message is null
        and j.payload#>>'{metadata,groupParticipation,enforcedBy}'='runtime-controller'
        and ((j.payload#>>'{metadata,groupParticipation,decision}'='agent_evaluation' and public.notification_decline_sentinel(j.summary))
          or (j.payload#>>'{metadata,groupParticipation,decision}'='silent'
            and j.payload#>>'{metadata,groupParticipation,reason}'='agent_declined'
            and (j.summary is null or btrim(j.summary)='' or public.notification_decline_sentinel(j.summary))))) into is_silent;
      -- agent.complete only swallows an authenticated decline when no answer
      -- has already arrived. Its final summary can still be NO_RESPONSE after
      -- one; that is not a quiet run.
      if is_silent and not exists(select 1 from public.conversation_messages m
        where m.run_id=new.id and m.project_id=new.project_id and m.role='assistant'
          and m.created_by is null and nullif(btrim(m.content),'') is not null
          and (lower(coalesce(m.metadata->>'messageType',m.metadata->>'message_type',''))
            not in ('command_execution','mcp_tool_call','web_search','file_change','status','runtime_alert',
                    'run_cancellation','runtime_switch','agent_job_thread','token_usage','reasoning',
                    'learn_router','todo_list','browser_decision','error')
            or (lower(coalesce(m.metadata->>'messageType',m.metadata->>'message_type',''))='status'
              and lower(coalesce(m.metadata#>>'{details,kind}',''))='agent_message'))
          and lower(btrim(coalesce(m.metadata#>>'{details,event,item,phase}','')))<>'commentary'
          and m.metadata #> '{presentation,hidden}' is distinct from 'true'::jsonb
          and m.metadata #> '{details,presentation,hidden}' is distinct from 'true'::jsonb
          and lower(coalesce(m.metadata->>'kind','')) not in ('runtime_alert','run_cancellation','runtime_switch','agent_job_thread'))
        then return new; end if;
    end if;
    event_type := case when new.status='success' then 'automation.completed' else 'automation.failed' end;
    perform public.notification_emit(event_type,automation_row.id,new.project_id,new.conversation_id,
      event_type||':run:'||new.id,now(),array[automation_row.user_id]);
  elsif new.status='failed' then
    if new.conversation_id is not null then
      recipients := public.notification_conversation_recipients(new.conversation_id);
    else
      select array_remove(array[p.user_id,project.owner_user_id],null) into recipients
        from public.projects project left join public.prompts p on p.id=new.prompt_id where project.id=new.project_id;
    end if;
    perform public.notification_emit('run.failed',new.id,new.project_id,new.conversation_id,
      'run.failed:'||new.id,now(),recipients);
  end if;
  return new;
end;
$$;
