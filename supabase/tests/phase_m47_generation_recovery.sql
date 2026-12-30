begin;

select no_plan();

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
) values
  ('00000000-0000-4000-8000-000000000000', '2b470000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'm47-admin@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2b470000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'm47-staff@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2b470000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'm47-kiosk@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2b470000-0000-4000-8000-000000000004', 'authenticated', 'authenticated', 'm47-kiosk-b@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '');

insert into public.profiles (id, auth_user_id, role, display_name) values
  ('3b470000-0000-4000-8000-000000000001', '2b470000-0000-4000-8000-000000000001', 'admin', 'M4.7 owner'),
  ('3b470000-0000-4000-8000-000000000002', '2b470000-0000-4000-8000-000000000002', 'staff', 'M4.7 cashier');
insert into public.employees (id, profile_id) values
  ('4b470000-0000-4000-8000-000000000001', '3b470000-0000-4000-8000-000000000001'),
  ('4b470000-0000-4000-8000-000000000002', '3b470000-0000-4000-8000-000000000002');
insert into public.kiosk_devices (id, auth_user_id, label, device_class, activation_state, origin_enabled, last_applied_seq, database_id) values
  ('5b470000-0000-4000-8000-000000000003', '2b470000-0000-4000-8000-000000000003', 'M4.7 kiosk', 'windows_kiosk', 'active', true, 1, 'db470000-0000-4000-8000-000000000001'),
  ('5b470000-0000-4000-8000-000000000004', '2b470000-0000-4000-8000-000000000004', 'M4.7 other kiosk', 'windows_kiosk', 'active', true, 0, 'db470000-0000-4000-8000-000000000002');

select set_config('app.stock_write', 'on', true);
insert into public.products (id, sku, status, name, source_label, base_unit, location_id, record_version)
values ('6b470000-0000-4000-8000-000000000001', 'SYL-00831', 'active', 'M4.7 crackers', 'M4.7 crackers', 'piece', '10000000-0000-4000-8000-000000000001', 1);
insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision)
values ('6b470000-0000-4000-8000-000000000001', 4, true, 1);
insert into public.stock_batches (id, product_id, quantity)
values ('7b470000-0000-4000-8000-000000000001', '6b470000-0000-4000-8000-000000000001', 4);
select set_config('app.stock_write', 'off', true);

insert into public.applied_events (event_id, device_id, generation, device_seq, event_type, payload_hash, result)
values ('8b470000-0000-4000-8000-000000000001', '5b470000-0000-4000-8000-000000000003', 1, 1, 'stock_receipt', 'm47-old-hash', 'applied');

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

select pg_temp.as_user('2b470000-0000-4000-8000-000000000003');
select is(
  (select public.sync_report(jsonb_build_object(
    'generation', 1, 'last_applied_seq', 0, 'database_id', 'db470000-0000-4000-8000-000000000099',
    'schema_version', 1, 'pending', '[]'::jsonb
  )) ->> 'reason'),
  'uncertain_restore',
  'a different database behind cloud history is an uncertain restore'
);
select is(
  (select public.sync_report(jsonb_build_object(
    'generation', 1, 'last_applied_seq', 1, 'database_id', 'db470000-0000-4000-8000-000000000001',
    'schema_version', 1, 'pending', '[]'::jsonb
  )) ->> 'status'),
  'healthy',
  'the bound database with matching history stays healthy'
);
select is(
  (select public.sync_report(jsonb_build_object(
    'generation', 1, 'last_applied_seq', 0, 'database_id', 'db470000-0000-4000-8000-000000000001',
    'schema_version', 1, 'pending', '[]'::jsonb
  )) ->> 'reason'),
  'missing_history',
  'the bound database behind cloud history stays a missing-history hold'
);
select is(
  (select public.sync_report(jsonb_build_object(
    'generation', 1, 'last_applied_seq', 2, 'database_id', 'db470000-0000-4000-8000-000000000001',
    'schema_version', 1, 'pending', '[]'::jsonb
  )) ->> 'reason'),
  'missing_history',
  'the bound database ahead of cloud history stays a missing-history hold'
);
select is(
  (select public.sync_report(jsonb_build_object(
    'generation', 1, 'last_applied_seq', 1, 'database_id', 'db470000-0000-4000-8000-000000000099',
    'schema_version', 1, 'pending', '[]'::jsonb
  )) ->> 'reason'),
  'uncertain_restore',
  'a mismatched database with equal history cannot continue as healthy'
);

reset role;
insert into public.sync_rejections (device_id, generation, device_seq, event_id, payload_hash, reason)
values ('5b470000-0000-4000-8000-000000000003', 1, 2, '8b470000-0000-4000-8000-000000000002', 'm47-reject', 'batch_cannot_absorb');

select pg_temp.as_user('2b470000-0000-4000-8000-000000000001');
select is(
  (select public.admin_issue_generation(
    '5b470000-0000-4000-8000-000000000003', 1, 'Recover the shop kiosk',
    '9b470000-0000-4000-8000-000000000001', false
  ) ->> 'error'),
  'quarantine_required',
  'issuance is refused while a current-generation rejection remains'
);
select is(
  (select public.admin_issue_generation(
    '5b470000-0000-4000-8000-000000000003', 1, 'Recover the shop kiosk',
    '9b470000-0000-4000-8000-000000000001', true
  ) ->> 'ok'),
  'true',
  'an admin can issue a new generation after quarantine acknowledgement'
);
select is(
  (select public.admin_issue_generation(
    '5b470000-0000-4000-8000-000000000003', 1, 'Recover the shop kiosk',
    '9b470000-0000-4000-8000-000000000001', true
  ) ->> 'duplicate'),
  'true',
  'an identical recovery retry does not increment generation again'
);
select is(
  (select public.admin_issue_generation(
    '5b470000-0000-4000-8000-000000000003', 1, 'A different recovery reason',
    '9b470000-0000-4000-8000-000000000001', true
  ) ->> 'error'),
  'recovery_conflict',
  'a contradictory recovery retry is refused'
);
select is(
  (select public.admin_issue_generation(
    '5b470000-0000-4000-8000-000000000003', 1, 'Recover the shop kiosk',
    '9b470000-0000-4000-8000-000000000002', true
  ) ->> 'error'),
  'stale_generation',
  'a second recovery against the old expected generation is refused'
);

reset role;
select is((select generation from public.kiosk_devices where id = '5b470000-0000-4000-8000-000000000003'), 2, 'issuance increments generation once');
select is((select last_applied_seq from public.kiosk_devices where id = '5b470000-0000-4000-8000-000000000003'), 0::bigint, 'issuance resets the current generation sequence');
select is((select count(*)::integer from public.applied_events where event_id = '8b470000-0000-4000-8000-000000000001'), 1, 'historical applied events stay preserved');
select is((select count(*)::integer from public.sync_rejections where event_id = '8b470000-0000-4000-8000-000000000002'), 1, 'quarantined rejection evidence stays preserved');

select pg_temp.as_user('2b470000-0000-4000-8000-000000000003');
select is(
  (select public.sync_report(jsonb_build_object(
    'generation', 1, 'last_applied_seq', 1, 'database_id', 'db470000-0000-4000-8000-000000000099',
    'schema_version', 1, 'pending', '[]'::jsonb
  )) ->> 'reason'),
  'uncertain_restore',
  'a mismatched database cannot adopt the newly issued generation'
);
select is(
  (select public.sync_report(jsonb_build_object(
    'generation', 1, 'last_applied_seq', 1, 'database_id', 'db470000-0000-4000-8000-000000000001',
    'schema_version', 1, 'pending', '[]'::jsonb
  )) ->> 'status'),
  'recover',
  'the bound database can adopt the issued generation'
);
select throws_ok(
  $$select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '8b470000-0000-4000-8000-000000000003',
    'generation', 1, 'device_seq', 2, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-21T00:00:00Z',
    'type', 'stock_receipt', 'actor_profile_id', '3b470000-0000-4000-8000-000000000002',
    'payload', jsonb_build_object('product_id', '6b470000-0000-4000-8000-000000000001', 'quantity', 1, 'note', 'old generation')
  )))$$,
  'P0001',
  'stale_generation',
  'an old-generation event cannot push after issuance'
);
select is(
  (select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '8b470000-0000-4000-8000-000000000004',
    'generation', 2, 'device_seq', 1, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-21T00:00:00Z',
    'type', 'stock_receipt', 'actor_profile_id', '3b470000-0000-4000-8000-000000000002',
    'payload', jsonb_build_object('product_id', '6b470000-0000-4000-8000-000000000001', 'quantity', 1, 'note', 'new generation')
  ))) -> 'results' -> 0 ->> 'status'),
  'applied',
  'the first new-generation event can apply'
);
select is(
  (select public.sync_report(jsonb_build_object(
    'generation', 2, 'last_applied_seq', 1, 'database_id', 'db470000-0000-4000-8000-000000000001',
    'schema_version', 1, 'pending', '[]'::jsonb
  )) ->> 'status'),
  'healthy',
  'ordinary synchronization continues after the first new-generation acknowledgement'
);
select is(
  (select public.sync_report(jsonb_build_object(
    'generation', 1, 'last_applied_seq', 1, 'database_id', 'db470000-0000-4000-8000-000000000001',
    'schema_version', 1, 'pending', '[]'::jsonb
  )) ->> 'status'),
  'recover',
  'an old-generation report after new-generation progress still requires recovery'
);
select is(
  (select public.sync_report(jsonb_build_object(
    'generation', 2, 'last_applied_seq', 0, 'database_id', 'db470000-0000-4000-8000-000000000099',
    'schema_version', 1, 'pending', '[]'::jsonb
  )) ->> 'reason'),
  'uncertain_restore',
  'a replacement database cannot continue on the issued generation'
);

reset role;
select is((select last_applied_seq from public.kiosk_devices where id = '5b470000-0000-4000-8000-000000000003'), 1::bigint, 'an old-generation report does not rewind the current generation sequence');
select pg_temp.as_user('2b470000-0000-4000-8000-000000000003');

reset role;
select is((select quantity from public.stock_balances where product_id = '6b470000-0000-4000-8000-000000000001'), 5::bigint, 'the new-generation event changes quantity once');
select is((select last_applied_seq from public.kiosk_devices where id = '5b470000-0000-4000-8000-000000000003'), 1::bigint, 'the new generation acknowledgement advances only the new sequence');

select pg_temp.as_user('2b470000-0000-4000-8000-000000000002');
select throws_ok(
  $$select public.admin_issue_generation(
    '5b470000-0000-4000-8000-000000000003', 2, 'Staff cannot recover',
    '9b470000-0000-4000-8000-000000000003', true
  )$$,
  '42501',
  'admin_required',
  'staff cannot issue a generation'
);

select * from finish();
rollback;
