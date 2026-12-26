-- Check the whole selection in one snapshot. No discovery, report text,
-- provider material or alternate credential is returned to the caller.
with routes as (
  select id, reporter_id, owner_id, project_id, conversation_id, automation_id,
         enabled, retired_at, all_source_projects, source_project_id
  from support_automation_routes
  where reporter_id=$5 or owner_id=$1 or project_id=$2 or conversation_id=$3 or automation_id=$4
)
select login.limit_resets_at, login.subscription_usage, statement_timestamp()
from automations a
join projects p on p.id=a.project_id and p.owner_user_id=a.user_id
join conversations c on c.id=a.conversation_id and c.project_id=p.id
join org_memberships om on om.org_id=p.org_id and om.user_id=a.user_id and om.role='owner'
join conversation_participants cp on cp.conversation_id=c.id and cp.user_id=a.user_id and cp.role='owner'
join user_credentials login on login.user_id=a.user_id and login.id=$6
where not pg_is_in_recovery()
  and a.user_id=$1 and p.id=$2 and c.id=$3 and a.id=$4
  and login.kind='codex_auth_json' and login.is_default and login.revoked_at is null
  and not exists (select from user_credentials u where u.user_id=a.user_id and u.is_default
                  and u.kind=login.kind and u.revoked_at is null and u.id<>login.id)
  and p.status='active' and p.project_type='customer'
  and (p.expires_at is null or p.expires_at>statement_timestamp())
  and not exists (select from projects x where x.id<>p.id and (x.org_id=p.org_id or x.owner_user_id=a.user_id))
  and (select count(*)=1 from org_memberships x where x.org_id=p.org_id or x.user_id=a.user_id)
  and not exists (select from project_memberships x where x.project_id=p.id or x.user_id=a.user_id)
  and c.created_by=a.user_id and c.visibility='private' and c.thread_kind='automation'
  and c.parent_conversation_id is null and coalesce(c.root_conversation_id,c.id)=c.id
  and not exists (select from conversation_participants x where x.conversation_id=c.id and x.user_id<>a.user_id)
  and a.mode='prompt' and a.result_visibility='private' and a.runtime_mode='existing'
  and a.status='paused' and a.schedule_kind='once' and a.run_at>statement_timestamp()
  and a.locked_until is null and a.last_run_at is null
  and encode(sha256(convert_to(a.prompt_text,'UTF8')), 'hex')=$7
  and not exists (select from automations x where x.id<>a.id and (x.user_id=a.user_id or x.project_id=p.id))
  and not exists (select from workspace_leases w where w.project_id=p.id and w.status='active')
  and not exists (select from agent_jobs j where j.project_id=p.id or j.conversation_id=c.id)
  and not exists (select from runs x where x.project_id=p.id or x.conversation_id=c.id)
  -- Unrelated reporter history is never a reason to run the automation.
  and not exists (select from bug_reports b where b.user_id=a.user_id or b.project_id=p.id)
  and (
    ($8::uuid is null and not (a.metadata ? 'supportSubscription') and not exists (select from routes))
    or ($8 is not null and (select count(*)=1 from routes)
      and exists (select from routes r where r.id=$8 and r.enabled=$9 and r.retired_at is null
                  and r.owner_id=a.user_id and r.project_id=p.id and r.conversation_id=c.id
                  and r.automation_id=a.id and r.reporter_id=$5
                  and r.all_source_projects and r.source_project_id is null)
      and a.metadata->'supportSubscription'=jsonb_build_object(
        'schemaVersion',1,'credentialId',login.id,'reporterId',$5::uuid,'oneSubmissionSha256',$10::text)
      and (
        ($11::uuid is null and not exists (select from support_automation_events e where e.route_id=$8))
        or ($11 is not null and (select count(*)=1 from support_automation_events e where e.route_id=$8)
          and exists (
            select from support_automation_events e
            join bug_reports b on b.id=e.report_id
            join support_automation_reproductions s on s.submission_id=e.id
            where e.route_id=$8 and b.id=$11 and b.created_at=$12
              and b.user_id=$5 and b.project_id is distinct from p.id
              and b.status='open' and b.duplicate_of is null and b.assignee is null and b.github_issue_url is null
              and e.kind='submitted' and e.source_id=b.id and not e.superseded
              and e.activity_at=b.created_at and e.activity_at=b.customer_last_message_at
              and e.run_id is null and e.job_id is null and e.claim_action is null
              and e.claimed_at is null and e.claimed_version is null
              and encode(sha256(convert_to(s.steps,'UTF8')), 'hex')=$10
          ))
      ))
  )
