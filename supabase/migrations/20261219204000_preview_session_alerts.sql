-- Live groups use conversation permissions, delivery preferences and the
-- existing queue. The controller derives recipients from a live session.
insert into public.notification_event_types (event_name, version, category, resource_type)
values ('preview.invited', 1, 'conversations', 'conversation'),
       ('preview.joined', 1, 'conversations', 'conversation')
on conflict do nothing;
