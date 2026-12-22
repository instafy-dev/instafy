-- Disposable database only. Retirement must preserve the original enrollment.
begin;
do $$
declare
    owner_id uuid := gen_random_uuid();
    reporter uuid := gen_random_uuid();
    destination uuid := gen_random_uuid();
    thread uuid := gen_random_uuid();
    successor_thread uuid := gen_random_uuid();
    original uuid := gen_random_uuid();
    successor uuid := gen_random_uuid();
    route uuid := gen_random_uuid();
    replacement uuid;
    old_report uuid := gen_random_uuid();
    old_event uuid := gen_random_uuid();
    policy jsonb := jsonb_build_object('supportSubscription', jsonb_build_object(
        'schemaVersion',1,'credentialId',gen_random_uuid(),'reporterId',reporter,
        'oneSubmissionSha256',repeat('a',64)));
begin
    insert into auth.users(id) values (owner_id),(reporter);
    insert into projects(id,owner_user_id,name,project_type,status)
        values (destination,owner_id,'fixture','customer','active');
    insert into conversations(id,project_id,created_by,visibility,thread_kind)
        values (thread,destination,owner_id,'private','automation'),
               (successor_thread,destination,owner_id,'private','automation');
    insert into automations(id,project_id,user_id,conversation_id,name,schedule_kind,interval_hours,status,metadata)
        values (original,destination,owner_id,thread,'original','hourly',24,'paused',policy),
               (successor,destination,owner_id,successor_thread,'successor','hourly',24,'paused','{}');
    insert into support_automation_routes(id,automation_id,conversation_id,project_id,owner_id,
                                          reporter_id,all_source_projects)
        values (route,original,thread,destination,owner_id,reporter,true);

    begin
        insert into support_automation_routes(automation_id,conversation_id,project_id,owner_id,reporter_id)
            values (successor,successor_thread,destination,owner_id,reporter);
        raise exception 'disabled route released its reporter';
    exception when unique_violation then null; end;

    begin
        insert into support_automation_routes(automation_id,conversation_id,project_id,owner_id,reporter_id,retired_at)
            values (successor,successor_thread,destination,owner_id,reporter,now());
        raise exception 'inserted a route as already retired';
    exception when check_violation then null; end;
    insert into bug_reports(id,user_id,message) values (old_report,reporter,'synthetic');
    insert into support_automation_events(id,route_id,report_id,source_id,activity_at,kind)
        values (old_event,route,old_report,old_report,now(),'submitted');
    insert into support_automation_reproductions values(old_event,'synthetic steps');
    update support_automation_routes set enabled=true where id=route;
    begin
        update support_automation_routes set enabled=false,retired_at=now() where id=route;
        raise exception 'retired a live route';
    exception when check_violation then null; end;
    update support_automation_routes set enabled=false where id=route;
    update automations set status='active' where id=original;
    begin
        update support_automation_routes set retired_at=now() where id=route;
        raise exception 'retired an active automation';
    exception when check_violation then null; end;
    update automations set status='paused' where id=original;
    insert into agent_jobs(project_id,conversation_id) values(destination,thread);
    begin
        update support_automation_routes set retired_at=now() where id=route;
        raise exception 'retired a destination with a queued job';
    exception when check_violation then null; end;
    delete from agent_jobs where conversation_id=thread;
    begin
        update support_automation_routes set all_source_projects=false,retired_at=now() where id=route;
        raise exception 'changed scope during retirement';
    exception when check_violation then null; end;

    update support_automation_routes set retired_at=clock_timestamp() where id=route;
    begin
        insert into automation_connection_offers
            (automation_id,owner_id,project_id,action,app_id,installation_id,account_id,repository_id)
            values (original,owner_id,destination,'github.repository.metadata.read',11,12,13,14);
        raise exception 'offered access to a retired automation';
    exception when check_violation then null; end;
    begin
        update support_automation_routes set retired_at=null where id=route;
        raise exception 'restored a retired route';
    exception when check_violation then null; end;
    begin
        update support_automation_routes set enabled=true where id=route;
        raise exception 'enabled a retired route';
    exception when check_violation then null; end;
    begin
        update support_automation_routes set reporter_id=null where id=route;
        raise exception 'erased a retired binding';
    exception when check_violation then null; end;

    begin
        insert into support_automation_routes(automation_id,conversation_id,project_id,owner_id,reporter_id)
            values (successor,thread,destination,owner_id,reporter);
        raise exception 'reused a retired conversation';
    exception when unique_violation then null; end;
    begin
        insert into support_automation_routes(automation_id,conversation_id,project_id,owner_id,reporter_id)
            values (original,successor_thread,destination,owner_id,reporter);
        raise exception 'reused a retired automation';
    exception when unique_violation then null; end;
    insert into support_automation_routes(automation_id,conversation_id,project_id,owner_id,reporter_id)
        values (successor,successor_thread,destination,owner_id,reporter) returning id into replacement;
    if not exists (select from support_automation_routes r join automations a on a.id=r.automation_id
            where r.id=route and r.reporter_id=reporter and r.all_source_projects
              and r.retired_at is not null and not r.enabled and a.id=original and a.metadata=policy)
       or not exists (select from support_automation_routes where id=replacement
              and reporter_id=reporter and retired_at is null and not enabled)
       or not exists (select from support_automation_events e join support_automation_reproductions s
                      on s.submission_id=e.id where e.id=old_event and e.route_id=route
                      and s.steps='synthetic steps')
       or exists (select from support_automation_events where route_id=replacement) then
        raise exception 'retirement rewrote the original enrollment or inherited work';
    end if;
    delete from auth.users where id=reporter;
    if (select count(*) from support_automation_routes
         where id in (route,replacement) and reporter_id is null) <> 2 then
        raise exception 'deleting a reporter must leave both destinations reserved';
    end if;
end $$;
rollback;
