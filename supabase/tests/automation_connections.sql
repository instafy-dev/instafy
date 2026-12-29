-- Runs after durable_notifications.sql, on a private disposable cluster.
begin;
insert into projects(id,owner_user_id) values
 ('00000000-0000-0000-0000-000000000221','00000000-0000-0000-0000-000000000002');
insert into automations(id,project_id,user_id,name,schedule_kind,interval_hours) values
 ('00000000-0000-0000-0000-000000000281','00000000-0000-0000-0000-000000000221',
  '00000000-0000-0000-0000-000000000002','Independent automation','hourly',1),
 ('00000000-0000-0000-0000-000000000282','00000000-0000-0000-0000-000000000020',
  '00000000-0000-0000-0000-000000000001','Other automation','hourly',1);

do $$
declare
  owner_a uuid := '00000000-0000-0000-0000-000000000001';
  owner_b uuid := '00000000-0000-0000-0000-000000000002';
  space_a uuid := '00000000-0000-0000-0000-000000000020';
  space_b uuid := '00000000-0000-0000-0000-000000000221';
  task_a uuid := '00000000-0000-0000-0000-000000000080';
  task_b uuid := '00000000-0000-0000-0000-000000000281';
  neighbor uuid := '00000000-0000-0000-0000-000000000282';
  cap text := 'github.repository.metadata.read';
  a uuid;
  b uuid;
  before_consent timestamptz := clock_timestamp() - interval '1 minute';
  event_at timestamptz;
  api_role text;
begin
  foreach api_role in array array['anon','authenticated','service_role'] loop
    if has_table_privilege(api_role,'public.automation_connections','select,insert,update,delete')
       or has_function_privilege(api_role,
        'public.automation_connection_current(uuid,uuid,uuid,uuid,text,bigint,bigint,bigint,bigint,timestamptz)','execute')
    then raise exception 'untrusted connection access for %',api_role; end if;
  end loop;
  assert (select relrowsecurity from pg_class where oid='public.automation_connections'::regclass);
  assert not exists(select from automation_connections);
  begin
    insert into automation_connections(automation_id,owner_id,project_id,action,app_id,installation_id,account_id,repository_id)
      values(task_a,owner_a,space_a,cap,11,12,13,14);
    raise exception 'connected a running automation';
  exception when check_violation then null; end;
  update automations set status='paused' where id in (task_a,task_b);
  begin
    insert into automation_connections(automation_id,owner_id,project_id,action,app_id,installation_id,account_id,repository_id)
      values(task_a,owner_b,space_b,cap,11,12,13,14);
    raise exception 'connected a different owner';
  exception when check_violation then null; end;
  update projects set expires_at=now()-interval '1 minute' where id=space_a;
  begin
    insert into automation_connections(automation_id,owner_id,project_id,action,app_id,installation_id,account_id,repository_id)
      values(task_a,owner_a,space_a,cap,11,12,13,14);
    raise exception 'connected an expired project';
  exception when check_violation then null; end;
  update projects set expires_at=null where id=space_a;
  insert into automation_connections(automation_id,owner_id,project_id,action,app_id,installation_id,account_id,repository_id)
    values(task_a,owner_a,space_a,cap,11,12,13,14) returning id into a;
  insert into automation_connections(automation_id,owner_id,project_id,action,app_id,installation_id,account_id,repository_id)
    values(task_b,owner_b,space_b,cap,21,22,23,24) returning id into b;
  begin
    insert into automation_connections(automation_id,owner_id,project_id,action,app_id,installation_id,account_id,repository_id)
      values(task_a,owner_a,space_a,cap,11,12,13,15);
    raise exception 'second active connection';
  exception when unique_violation then null; end;
  update automations set status='active' where id in (task_a,task_b);
  event_at := clock_timestamp();
  assert automation_connection_current(a,owner_a,space_a,task_a,cap,11,12,13,14,event_at);
  assert automation_connection_current(b,owner_b,space_b,task_b,cap,21,22,23,24,event_at);
  assert not automation_connection_current(b,owner_a,space_a,task_a,cap,11,12,13,14,event_at);
  assert not automation_connection_current(a,owner_b,space_a,task_a,cap,11,12,13,14,event_at);
  assert not automation_connection_current(a,owner_a,space_b,task_a,cap,11,12,13,14,event_at);
  assert not automation_connection_current(a,owner_a,space_a,neighbor,cap,11,12,13,14,event_at);
  assert not automation_connection_current(a,owner_a,space_a,task_a,'github.pull_request.create',11,12,13,14,event_at);
  assert not automation_connection_current(a,owner_a,space_a,task_a,cap,21,12,13,14,event_at);
  assert not automation_connection_current(a,owner_a,space_a,task_a,cap,11,22,13,14,event_at);
  assert not automation_connection_current(a,owner_a,space_a,task_a,cap,11,12,23,14,event_at);
  assert not automation_connection_current(a,owner_a,space_a,task_a,cap,11,12,13,24,event_at);
  assert not automation_connection_current(a,owner_a,space_a,task_a,cap,11,12,13,14,before_consent);
  assert not automation_connection_current(a,owner_a,space_a,task_a,cap,11,12,13,14,'infinity');
  assert not automation_connection_current(a,owner_a,space_a,task_a,cap,11,12,13,14,null);
  update automations set status='paused' where id=task_a;
  assert not automation_connection_current(a,owner_a,space_a,task_a,cap,11,12,13,14,event_at);
  update automations set status='active' where id=task_a;
  update projects set expires_at=now()-interval '1 minute' where id=space_a;
  assert not automation_connection_current(a,owner_a,space_a,task_a,cap,11,12,13,14,event_at);
  update projects set status='deleted',expires_at=null where id=space_a;
  assert not automation_connection_current(a,owner_a,space_a,task_a,cap,11,12,13,14,event_at);
  update projects set status='active' where id=space_a;
  assert automation_connection_current(a,owner_a,space_a,task_a,cap,11,12,13,14,event_at);
  begin
    update automation_connections set repository_id=24 where id=a;
    raise exception 'retargeted an existing connection';
  exception when check_violation then null; end;
  update automation_connections set revoked_at=clock_timestamp() where id=a;
  assert not automation_connection_current(a,owner_a,space_a,task_a,cap,11,12,13,14,event_at);
  begin
    update automation_connections set revoked_at=null where id=a;
    raise exception 'restored revoked connection';
  exception when check_violation then null; end;
  assert automation_connection_current(b,owner_b,space_b,task_b,cap,21,22,23,24,event_at);
  update automations set status='paused' where id=task_a;
  insert into automation_connections(automation_id,owner_id,project_id,action,app_id,installation_id,account_id,repository_id)
    values(task_a,owner_a,space_a,cap,11,12,13,14) returning id into a;
  update automations set status='active' where id=task_a;
  assert not automation_connection_current(a,owner_a,space_a,task_a,cap,11,12,13,14,event_at);
  assert automation_connection_current(a,owner_a,space_a,task_a,cap,11,12,13,14,clock_timestamp());
  delete from automations where id=task_b;
  assert not exists(select from automation_connections where id=b);
end $$;
-- Offers are server evidence. A caller cannot turn an invitation into a
-- different permission, restore it, or use an unrelated existing binding.
do $$
declare
  api_role text;
  offer uuid;
  task uuid := '00000000-0000-0000-0000-000000000282';
  cap text := 'github.repository.metadata.read';
begin
  foreach api_role in array array['anon','authenticated','service_role'] loop
    assert not has_table_privilege(api_role,'public.automation_connection_offers','select,insert,update,delete');
    assert not has_function_privilege(api_role,'public.guard_automation_connection_offer()','execute');
  end loop;
  assert (select relrowsecurity from pg_class where oid='public.automation_connection_offers'::regclass);
  assert not exists(select from automation_connection_offers);
  update automations set status='paused' where id=task;
  begin
    insert into automation_connection_offers(automation_id,owner_id,project_id,action,app_id,installation_id,account_id,repository_id,expires_at)
      select id,user_id,project_id,cap,11,12,13,14,now()+interval '20 minutes' from automations where id=task;
    raise exception 'unbounded offer';
  exception when check_violation then null; end;
  begin
    insert into automation_connection_offers(automation_id,owner_id,project_id,action,app_id,installation_id,account_id,repository_id)
      select id,user_id,project_id,'github.pull_request.create',11,12,13,14 from automations where id=task;
    raise exception 'write offer';
  exception when check_violation then null; end;
  insert into automation_connection_offers(automation_id,owner_id,project_id,action,app_id,installation_id,account_id,repository_id)
    select id,user_id,project_id,cap,11,12,13,14 from automations where id=task returning id into offer;
  begin
    update automation_connection_offers set repository_id=15 where id=offer;
    raise exception 'retargeted offer';
  exception when check_violation then null; end;
  begin
    update automation_connection_offers set connection_id=(select id from automation_connections where revoked_at is null)
      where id=offer;
    raise exception 'accepted another automation’s grant';
  exception when check_violation then null; end;
  update automation_connection_offers set revoked_at=now() where id=offer;
  begin
    update automation_connection_offers set revoked_at=null where id=offer;
    raise exception 'restored withdrawn offer';
  exception when check_violation then null; end;
end $$;
rollback;

-- Consent for a completed proposal is separate from the metadata offer.
begin;
do $$
declare
  owner_id_ uuid := '00000000-0000-0000-0000-000000000001';
  space uuid := '00000000-0000-0000-0000-000000000020';
  task uuid := '00000000-0000-0000-0000-000000000080';
  cap text := 'github.repository.metadata.read';
  offer uuid;
  binding uuid;
  consent uuid;
  granted timestamptz;
  activity timestamptz;
  api_role text;
begin
  foreach api_role in array array['anon','authenticated','service_role'] loop
    assert not has_table_privilege(api_role,'public.automation_proposal_permissions','select,insert,update,delete');
    assert not has_function_privilege(api_role,
      'public.automation_proposal_permission_current(uuid,uuid,uuid,uuid,uuid,bigint,bigint,bigint,bigint,timestamptz)','execute');
  end loop;
  assert (select relrowsecurity from pg_class where oid='public.automation_proposal_permissions'::regclass);
  assert not exists(select from automation_proposal_permissions);
  update automations set status='paused',locked_until=null where id=task;
  insert into automation_connection_offers(automation_id,owner_id,project_id,action,app_id,installation_id,account_id,repository_id)
    values(task,owner_id_,space,cap,11,12,13,14) returning id into offer;
  insert into automation_connections(automation_id,owner_id,project_id,action,app_id,installation_id,account_id,repository_id)
    values(task,owner_id_,space,cap,11,12,13,14) returning id into binding;
  begin
    insert into automation_proposal_permissions(connection_id) values(binding);
    raise exception 'unverified metadata binding accepted';
  exception when check_violation then null; end;
  update automation_connection_offers set connection_id=binding where id=offer;
  update automations set status='active' where id=task;
  assert automation_connection_current(binding,owner_id_,space,task,cap,11,12,13,14,clock_timestamp());
  assert not automation_connection_current(binding,owner_id_,space,task,'github.pull_request.propose',11,12,13,14,clock_timestamp());
  begin
    insert into automation_proposal_permissions(connection_id) values(binding);
    raise exception 'grant for active automation';
  exception when check_violation then null; end;
  update automations set status='paused' where id=task;
  assert not automation_proposal_permission_current(gen_random_uuid(),binding,owner_id_,space,task,11,12,13,14,clock_timestamp());
  insert into automation_proposal_permissions(connection_id,granted_at) values(binding,'epoch') returning id,granted_at into consent,granted;
  assert granted>=now();
  assert not automation_proposal_permission_current(consent,binding,owner_id_,space,task,11,12,13,14,granted);
  activity:=clock_timestamp();
  assert automation_proposal_permission_current(consent,binding,owner_id_,space,task,11,12,13,14,activity);
  assert not automation_proposal_permission_current(consent,binding,owner_id_,space,task,11,12,13,15,activity);
  assert not automation_proposal_permission_current(consent,binding,owner_id_,gen_random_uuid(),task,11,12,13,14,activity);
  assert not automation_proposal_permission_current(consent,binding,owner_id_,space,task,11,12,13,14,'infinity');
  assert not automation_connection_current(binding,owner_id_,space,task,cap,11,12,13,14,activity);
  update automations set locked_until=clock_timestamp()+interval '1 minute' where id=task;
  assert not automation_proposal_permission_current(consent,binding,owner_id_,space,task,11,12,13,14,activity);
  update automations set locked_until=null where id=task;
  begin
    update automation_proposal_permissions set revoked_at=now(),granted_at='epoch' where id=consent;
    raise exception 'changed consent history';
  exception when check_violation then null; end;
  update automation_proposal_permissions set revoked_at=now() where id=consent;
  assert not automation_proposal_permission_current(consent,binding,owner_id_,space,task,11,12,13,14,activity);
  begin
    update automation_proposal_permissions set revoked_at=null where id=consent;
    raise exception 'restored revoked consent';
  exception when check_violation then null; end;
  begin
    insert into automation_proposal_permissions(connection_id) values(binding);
    raise exception 'replayed revoked consent';
  exception when unique_violation then null; end;
  update automations set status='active' where id=task;
  assert automation_connection_current(binding,owner_id_,space,task,cap,11,12,13,14,activity);
end $$;

-- A transfer must not expose the original owner's private event draft,
-- even when they retain access to their own scheduled tasks as a builder.
insert into projects(id,owner_user_id) values
 ('00000000-0000-0000-0000-000000000231','00000000-0000-0000-0000-000000000002');
insert into automations(id,project_id,user_id,name,schedule_kind,interval_hours) values
 ('00000000-0000-0000-0000-000000000291','00000000-0000-0000-0000-000000000231',
  '00000000-0000-0000-0000-000000000002','Scheduled task','hourly',1);
insert into automations(id,project_id,user_id,name,schedule_kind,status) values
 ('00000000-0000-0000-0000-000000000293','00000000-0000-0000-0000-000000000231',
  '00000000-0000-0000-0000-000000000002','Incoming reports','event','paused');
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-0000-0000-000000000002';
set local request.jwt.claim.role = 'authenticated';
do $$ begin
  assert exists(select from automations where id='00000000-0000-0000-0000-000000000293'),
    'owner could not read draft';
end $$;
reset role;

update projects set owner_user_id='00000000-0000-0000-0000-000000000001'
  where id='00000000-0000-0000-0000-000000000231';
insert into project_memberships(project_id,user_id,role) values
 ('00000000-0000-0000-0000-000000000231','00000000-0000-0000-0000-000000000002','builder')
 on conflict (project_id,user_id) do update set role='builder';
set local role authenticated;
do $$ begin
  assert exists(select from automations where id='00000000-0000-0000-0000-000000000291'),
    'former owner unexpectedly lost access to their own schedule';
  assert not exists(select from automations where id='00000000-0000-0000-0000-000000000293'),
    'former owner can still read event draft';
end $$;
set local request.jwt.claim.sub = '00000000-0000-0000-0000-000000000001';
do $$ begin
  assert not exists(select from automations where id='00000000-0000-0000-0000-000000000293'),
    'new owner inherited a private draft';
end $$;
reset role;
rollback;
