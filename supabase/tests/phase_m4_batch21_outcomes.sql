begin;

select no_plan();

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
) values
  ('00000000-0000-4000-8000-000000000000', '2b211000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'b21-out-admin@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2b211000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'b21-out-staff@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2b211000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'b21-out-kiosk@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '');

insert into public.profiles (id, auth_user_id, role, display_name) values
  ('3b211000-0000-4000-8000-000000000001', '2b211000-0000-4000-8000-000000000001', 'admin', 'Batch 2.1 outcome owner'),
  ('3b211000-0000-4000-8000-000000000002', '2b211000-0000-4000-8000-000000000002', 'staff', 'Batch 2.1 outcome cashier');
insert into public.employees (id, profile_id) values
  ('4b211000-0000-4000-8000-000000000001', '3b211000-0000-4000-8000-000000000001'),
  ('4b211000-0000-4000-8000-000000000002', '3b211000-0000-4000-8000-000000000002');
insert into public.kiosk_devices (id, auth_user_id, label, device_class, activation_state, origin_enabled, generation, last_applied_seq, database_id) values
  ('5b211000-0000-4000-8000-000000000003', '2b211000-0000-4000-8000-000000000003', 'Batch 2.1 outcome kiosk', 'windows_kiosk', 'active', true, 2, 0, 'db211000-0000-4000-8000-000000000001');

insert into public.applied_events (event_id, device_id, generation, device_seq, event_type, payload_hash, result)
values ('8b211000-0000-4000-8000-000000000001', '5b211000-0000-4000-8000-000000000003', 1, 1, 'stock_receipt', 'applied-hash', 'applied');
insert into public.sync_rejections (device_id, generation, device_seq, event_id, payload_hash, reason)
values ('5b211000-0000-4000-8000-000000000003', 1, 2, '8b211000-0000-4000-8000-000000000002', 'rejected-hash', 'needs_baseline');
insert into public.sequence_voids (device_id, generation, device_seq, rejected_event_id, payload_hash, reason, actor_profile_id)
values ('5b211000-0000-4000-8000-000000000003', 1, 3, '8b211000-0000-4000-8000-000000000003', 'void-hash', 'voided head', '3b211000-0000-4000-8000-000000000001');

create function pg_temp.ensure_session(p_user uuid) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  sid uuid;
begin
  select id into sid from auth.sessions where user_id = p_user order by created_at desc nulls last limit 1;
  if sid is null then
    sid := gen_random_uuid();
    insert into auth.sessions (id, user_id, created_at, updated_at) values (sid, p_user, now(), now());
  end if;
  return sid;
end $$;

create function pg_temp.as_user(p_user uuid) returns void language plpgsql as $$
declare
  sid uuid;
begin
  sid := pg_temp.ensure_session(p_user);
  perform set_config('request.jwt.claim.sub', p_user::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated', 'session_id', sid)::text, true);
  execute 'set local role authenticated';
end $$;

select pg_temp.as_user('2b211000-0000-4000-8000-000000000003');
select is(
  (select public.sync_generation_outcomes(1, jsonb_build_array(
    jsonb_build_object('event_id', '8b211000-0000-4000-8000-000000000001', 'device_seq', 1, 'payload_hash', 'applied-hash'),
    jsonb_build_object('event_id', '8b211000-0000-4000-8000-000000000002', 'device_seq', 2, 'payload_hash', 'rejected-hash'),
    jsonb_build_object('event_id', '8b211000-0000-4000-8000-000000000003', 'device_seq', 3, 'payload_hash', 'void-hash'),
    jsonb_build_object('event_id', '8b211000-0000-4000-8000-000000000004', 'device_seq', 4, 'payload_hash', 'missing-hash')
  )) -> 'results' -> 0 ->> 'outcome'),
  'applied',
  'the device can read a committed old-generation outcome'
);
select is(
  (select public.sync_generation_outcomes(1, jsonb_build_array(
    jsonb_build_object('event_id', '8b211000-0000-4000-8000-000000000002', 'device_seq', 2, 'payload_hash', 'rejected-hash')
  )) -> 'results' -> 0 ->> 'outcome'),
  'rejected',
  'the device can read a rejected old-generation outcome'
);
select is(
  (select public.sync_generation_outcomes(1, jsonb_build_array(
    jsonb_build_object('event_id', '8b211000-0000-4000-8000-000000000003', 'device_seq', 3, 'payload_hash', 'void-hash')
  )) -> 'results' -> 0 ->> 'outcome'),
  'voided',
  'the device can read a voided old-generation outcome'
);
select is(
  (select public.sync_generation_outcomes(1, jsonb_build_array(
    jsonb_build_object('event_id', '8b211000-0000-4000-8000-000000000004', 'device_seq', 4, 'payload_hash', 'missing-hash')
  )) -> 'results' -> 0 ->> 'outcome'),
  'missing',
  'an uncommitted old-generation event is reported missing'
);
select is(
  (select public.sync_generation_outcomes(1, jsonb_build_array(
    jsonb_build_object('event_id', '8b211000-0000-4000-8000-000000000001', 'device_seq', 1, 'payload_hash', 'other-hash')
  )) -> 'results' -> 0 ->> 'outcome'),
  'conflict',
  'a hash mismatch is reported as a conflict'
);
select throws_ok(
  $$select public.sync_generation_outcomes(2, '[]'::jsonb)$$,
  '22023',
  'stale_generation',
  'the current generation cannot be queried as an old-generation outcome'
);

reset role;
select pg_temp.as_user('2b211000-0000-4000-8000-000000000002');
select throws_ok(
  $$select public.sync_generation_outcomes(1, '[]'::jsonb)$$,
  '42501',
  'device_unauthorized',
  'staff cannot read generation outcomes'
);

select * from finish();
rollback;
