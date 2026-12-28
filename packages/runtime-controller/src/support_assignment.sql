-- Trusted controller only. Read the stored artifacts on this connection,
-- never from the runtime, and never return them to the observer.
select j.artifacts
from support_automation_events e
join support_automation_reproductions s on s.submission_id=e.id
join support_automation_routes r on r.id=e.route_id
join bug_reports b on b.id=e.report_id and b.user_id=r.reporter_id
join automations a on a.id=r.automation_id and a.user_id=r.owner_id
  and a.project_id=r.project_id and a.conversation_id=r.conversation_id
join projects p on p.id=r.project_id and p.owner_user_id=r.owner_id
join conversations c on c.id=r.conversation_id and c.project_id=p.id
join org_memberships om on om.org_id=p.org_id and om.user_id=r.owner_id and om.role='owner'
join conversation_participants cp on cp.conversation_id=c.id and cp.user_id=r.owner_id and cp.role='owner'
join agent_jobs j on j.id=e.job_id and j.run_id=e.run_id and j.project_id=p.id and j.conversation_id=c.id
join runs run on run.id=e.run_id and run.project_id=p.id and run.conversation_id=c.id
join user_credentials login on login.id=j.credential_id and login.user_id=r.owner_id
join workspace_leases w on w.project_id=p.id and w.user_id=r.owner_id and w.runtime_id=j.leased_by_runtime_id
join workspace_origins o on o.project_id=p.id
where e.id=$1 and b.id=$2 and r.id=$3 and r.reporter_id=$4 and r.owner_id=$5 and a.id=$6
  and p.id=$7 and c.id=$8 and run.id=$9 and j.id=$10 and login.id=$11
  and w.runtime_id=$12 and w.id=$13 and o.id=$14
  -- Private destination and unchanged owner.
  and r.enabled and r.retired_at is null and r.project_id is distinct from b.project_id
  and r.all_source_projects and r.source_project_id is null
  and ((not $20::boolean and a.status='active')
       or ($20 and a.status='paused' and a.locked_until is null))
  and a.mode='prompt' and a.result_visibility='private'
  and p.status='active' and p.project_type='customer' and (p.expires_at is null or p.expires_at>clock_timestamp())
  and not exists (select from projects x where x.id<>p.id and x.status<>'deleted'
                  and (x.org_id=p.org_id or x.owner_user_id=r.owner_id))
  and c.created_by=r.owner_id and c.visibility='private' and c.thread_kind='automation'
  and c.parent_conversation_id is null and coalesce(c.root_conversation_id,c.id)=c.id
  and not exists (select from conversation_participants x where x.conversation_id=c.id and x.user_id<>r.owner_id)
  and (select count(*)=1 from org_memberships x where x.org_id=p.org_id or x.user_id=r.owner_id)
  and not exists (select from project_memberships x where x.project_id=p.id or x.user_id=r.owner_id)
  -- A later reply or a new assignment invalidates even a successful run.
  and not e.superseded and e.kind='submitted' and e.source_id=b.id
  and e.claim_action='investigate' and e.claimed_at is not null
  and b.status='open' and b.duplicate_of is null
  -- Only a locked delivery receipt can supply a linked report version.
  and ($21::timestamptz is not null or (
    b.assignee='autofix' and b.github_issue_url is null
    and (select count(*)=2 and bool_or(label='autofix:claimed')
       and bool_or(label='autofix:worker:' || e.id::text)
       from jsonb_array_elements_text(b.labels) labels(label)
       where label ~ '^[[:space:]]*autofix:')
  ))
  and not exists (select from support_automation_events x where x.report_id=b.id and x.id<>e.id)
  and e.activity_at=$15 and b.customer_last_message_at=e.activity_at
  and e.claimed_version=$16 and b.updated_at=coalesce($21,e.claimed_version)
  -- Reuse the dispatcher's exact opt-in rules. A credential UUID alone cannot match.
  and a.metadata->'supportSubscription'=$17::jsonb and {pin}
  and j.payload->>'support_enrollment' is not distinct from ({enrollment})
  and login.kind='codex_auth_json' and login.revoked_at is null and login.is_default
  and j.engine is null and j.grant_ids is null and j.persistent_model_requests is null
  and j.intent='feature' and j.payload->'support_subscription_only'='true'::jsonb
  and run.metadata->>'aiAccessMode'='byoc' and run.metadata->'managedAiUsed'='false'::jsonb
  and not exists (select from bug_reports x where x.user_id=r.owner_id or x.project_id=p.id)
  and not exists (select from agent_jobs x where (x.project_id=p.id or x.conversation_id=c.id)
      and not exists (select from support_automation_events y
                      where y.route_id=r.id and y.job_id=x.id and y.run_id=x.run_id))
  and not exists (select from runs x where (x.project_id=p.id or x.conversation_id=c.id)
      and not exists (select from support_automation_events y where y.route_id=r.id and y.run_id=x.id))
  and (a.metadata->'supportSubscription'->'schemaVersion'='2'::jsonb
       or not exists (select from support_automation_events x where x.route_id=r.id and x.id<>e.id))
  -- Completed job, successful run and historical workspace lease.
  and j.status='completed' and j.outcome='succeeded' and j.error_message is null
  and j.completed_at is not null and j.lease_expires_at is null and run.status='success'
  and not exists (select from agent_jobs x where x.run_id=j.run_id and x.id<>j.id)
  -- A retry can reuse the same runtime and job. Reject a save from an earlier attempt.
  and j.lease_attempts>0 and w.acquired_at>=j.leased_at
  -- A lease spanning the claim counts as a possible writer but can never
  -- be the save. Reject competing writers even for a supplied binding.
  and w.acquired_at>=e.claimed_at
  and ($21 is not null or not exists (
      select from lateral ({writers}) other_writer
       where (other_writer.id, other_writer.origin_id) is distinct from (w.id, o.id)))
  and w.status='released' and w.released_at between w.acquired_at and j.completed_at
  and w.released_at<=w.expires_at
  and w.metadata->>'source'='runtime-agent'
  and w.metadata->>'jobId'=j.id::text and w.metadata->>'runId'=j.run_id::text
  and w.metadata->>'runtimeId'=w.runtime_id::text
  -- Do not trust a runtime-authored origin ID alone. The server must
  -- have issued a write grant for this exact lease before the handoff.
  -- Grant rows may be pruned after linkage. Never relax the initial check.
  and ($21 is not null or exists (select from origin_access_grants g
              where g.project_id=p.id and g.origin_id=o.id and g.user_id=r.owner_id
                and g.lease_id=w.id and g.token_type='http' and 'fs.write'=any(g.scopes)
                and g.jti is not null and not (coalesce(g.metadata,'{{}}'::jsonb) ? 'personalWrite')
                and g.issued_at<=w.released_at and g.expires_at>w.acquired_at
              for share of g skip locked))
  -- The checkpoint binds the exact receipt spelling and the original shared steps.
  and octet_length(s.steps) between 1 and 2048 and btrim(s.steps)<>''
  and encode(sha256(convert_to('[' || to_json(e.id)::text || ',"submitted","investigate",'
      || to_json($18::text)::text || ',' || to_json(s.steps)::text || ']', 'UTF8')), 'hex')=$19
for share of b,e,s,r,a,c,p,j,run,login,w,o,om,cp skip locked
