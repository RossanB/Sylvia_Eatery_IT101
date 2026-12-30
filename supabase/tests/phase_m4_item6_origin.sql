begin;

select no_plan();

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
) values
  ('00000000-0000-4000-8000-000000000000', '2b000000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'item6o-admin@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2b000000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'item6o-staff@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2b000000-0000-4000-8000-000000000011', 'authenticated', 'authenticated', 'item6o-admin-off@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2b000000-0000-4000-8000-000000000012', 'authenticated', 'authenticated', 'item6o-admin-on@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2b000000-0000-4000-8000-000000000013', 'authenticated', 'authenticated', 'item6o-staff-phone@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2b000000-0000-4000-8000-000000000014', 'authenticated', 'authenticated', 'item6o-disabled@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2b000000-0000-4000-8000-000000000015', 'authenticated', 'authenticated', 'item6o-revoked@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2b000000-0000-4000-8000-000000000016', 'authenticated', 'authenticated', 'item6o-pending@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2b000000-0000-4000-8000-000000000017', 'authenticated', 'authenticated', 'item6o-unbound@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2b000000-0000-4000-8000-000000000018', 'authenticated', 'authenticated', 'item6o-kiosk@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '');

insert into public.profiles (id, auth_user_id, role, display_name) values
  ('3b000000-0000-4000-8000-000000000001', '2b000000-0000-4000-8000-000000000001', 'admin', 'Item 6 origin owner'),
  ('3b000000-0000-4000-8000-000000000002', '2b000000-0000-4000-8000-000000000002', 'staff', 'Item 6 origin cashier');
insert into public.employees (id, profile_id) values
  ('4b000000-0000-4000-8000-000000000001', '3b000000-0000-4000-8000-000000000001'),
  ('4b000000-0000-4000-8000-000000000002', '3b000000-0000-4000-8000-000000000002');

insert into public.kiosk_devices (id, auth_user_id, label, device_class, activation_state, origin_enabled, bound_profile_id, bound_credential_epoch) values
  ('5b000000-0000-4000-8000-000000000011', '2b000000-0000-4000-8000-000000000011', 'Origin off admin phone', 'admin_android', 'active', false, '3b000000-0000-4000-8000-000000000001', 1),
  ('5b000000-0000-4000-8000-000000000012', '2b000000-0000-4000-8000-000000000012', 'Origin on admin phone', 'admin_android', 'active', true, '3b000000-0000-4000-8000-000000000001', 1),
  ('5b000000-0000-4000-8000-000000000013', '2b000000-0000-4000-8000-000000000013', 'Staff phone', 'staff_android', 'active', false, '3b000000-0000-4000-8000-000000000002', 1),
  ('5b000000-0000-4000-8000-000000000014', '2b000000-0000-4000-8000-000000000014', 'Disabled admin phone', 'admin_android', 'disabled', false, '3b000000-0000-4000-8000-000000000001', 1),
  ('5b000000-0000-4000-8000-000000000015', '2b000000-0000-4000-8000-000000000015', 'Revoked admin phone', 'admin_android', 'disabled', false, '3b000000-0000-4000-8000-000000000001', 1),
  ('5b000000-0000-4000-8000-000000000017', '2b000000-0000-4000-8000-000000000017', 'Unbound admin phone', 'admin_android', 'active', false, null, null),
  ('5b000000-0000-4000-8000-000000000018', '2b000000-0000-4000-8000-000000000018', 'Origin kiosk', 'windows_kiosk', 'active', true, null, null);
insert into public.kiosk_devices (id, auth_user_id, label)
values ('5b000000-0000-4000-8000-000000000016', '2b000000-0000-4000-8000-000000000016', 'Pending phone');
update public.kiosk_devices set revoked_at = now() where id = '5b000000-0000-4000-8000-000000000015';

select set_config('app.stock_write', 'on', true);
insert into public.products (id, sku, status, name, source_label, base_unit, location_id, selling_price_centavos, record_version)
values ('6b000000-0000-4000-8000-000000000001', 'SYL-00891', 'active', 'Origin crackers', 'Origin crackers', 'piece', '10000000-0000-4000-8000-000000000001', 1500, 1);
insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision)
values ('6b000000-0000-4000-8000-000000000001', 6, true, 1);
insert into public.stock_batches (id, product_id, quantity)
values ('7b000000-0000-4000-8000-000000000001', '6b000000-0000-4000-8000-000000000001', 6);
insert into public.product_costs (product_id, cost_centavos)
values ('6b000000-0000-4000-8000-000000000001', 400);
select set_config('app.stock_write', 'off', true);

create function pg_temp.ensure_session(p_user uuid) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  sid uuid;
begin
  sid := gen_random_uuid();
  insert into auth.sessions (id, user_id, created_at, updated_at) values (sid, p_user, now(), now());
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

select pg_temp.as_user('2b000000-0000-4000-8000-000000000011');
select is((select public.sync_admin_android_dataset() ->> 'dataset'), 'admin_android', 'an origin-disabled administrator phone can still retrieve its dataset');
select throws_ok(
  $$select public.sync_declare_queue(jsonb_build_object(
    'generation', 1, 'declaration_seq', 1, 'business_date', '2026-12-27', 'close_attempt', 0,
    'last_applied_seq', 0, 'last_acked_seq', 0, 'pending_count', 0, 'rejected_count', 0, 'held_count', 0, 'conflict_count', 0
  ))$$,
  'P0001',
  'origin_disabled',
  'an origin-disabled administrator phone cannot declare queue state'
);
select is((select public.sync_admin_android_dataset() ->> 'origin_enabled'), 'false', 'the origin-disabled administrator dataset reports origin off');
select ok((select public.sync_admin_android_dataset() -> 'costs') is not null, 'the origin-disabled administrator dataset still includes costs');
select is((select public.sync_android_pull(0) ->> 'device_id'), '5b000000-0000-4000-8000-000000000011', 'an origin-disabled administrator phone can still pull eligible commands');
select is((select public.sync_android_ack(array[]::uuid[]) ->> 'ok'), 'true', 'an origin-disabled administrator phone can still acknowledge eligible commands');
select is((select public.sync_device_access_status() ->> 'access'), 'active', 'an origin-disabled administrator phone can still check access status');
select throws_ok($$select public.sync_android_push('[]'::jsonb)$$, 'P0001', 'origin_disabled', 'an origin-disabled administrator phone cannot push operational events');
select throws_ok($$select public.sync_push('[]'::jsonb)$$, '42501', 'device_unauthorized', 'an administrator phone still cannot use the Windows push path');
select is((select public.sync_snapshot() ->> 'error'), 'device_unauthorized', 'an administrator phone still cannot retrieve the Windows snapshot');

reset role;
select pg_temp.as_user('2b000000-0000-4000-8000-000000000012');
select is((select public.sync_admin_android_dataset() ->> 'origin_enabled'), 'true', 'the origin-enabled administrator dataset reports origin on');
select is((select public.sync_android_pull(0) ->> 'device_id'), '5b000000-0000-4000-8000-000000000012', 'an origin-enabled administrator phone can pull eligible commands');
select is((select public.sync_android_ack(array[]::uuid[]) ->> 'ok'), 'true', 'an origin-enabled administrator phone can acknowledge eligible commands');
select is((select public.sync_device_access_status() ->> 'origin_enabled'), 'true', 'access status reports the authoritative origin capability');
select is(
  (select public.sync_android_push(jsonb_build_array(jsonb_build_object(
    'event_id', '8b000000-0000-4000-8000-000000000001',
    'type', 'stock_receipt',
    'actor_profile_id', '3b000000-0000-4000-8000-000000000001',
    'device_id', '5b000000-0000-4000-8000-000000000012',
    'generation', 1,
    'device_seq', 1,
    'payload_version', 2,
    'schema_version', 1,
    'created_at', '2026-12-27T00:00:00Z',
    'payload', jsonb_build_object(
      'lines', jsonb_build_array(jsonb_build_object(
        'product_id', '6b000000-0000-4000-8000-000000000001',
        'quantity', 2,
        'note', 'Origin receipt',
        'line_id', '8b000000-0000-4000-8000-000000000011',
        'batch_id', '8b000000-0000-4000-8000-000000000012'
      ))
    )
  ))) -> 'results' -> 0 ->> 'status'),
  'applied',
  'an origin-enabled administrator phone can push an authorized receipt'
);
select is(
  (select public.sync_android_push(jsonb_build_array(jsonb_build_object(
    'event_id', '8b000000-0000-4000-8000-000000000001',
    'type', 'stock_receipt',
    'actor_profile_id', '3b000000-0000-4000-8000-000000000001',
    'device_id', '5b000000-0000-4000-8000-000000000012',
    'generation', 1,
    'device_seq', 1,
    'payload_version', 2,
    'schema_version', 1,
    'created_at', '2026-12-27T00:00:00Z',
    'payload', jsonb_build_object(
      'lines', jsonb_build_array(jsonb_build_object(
        'product_id', '6b000000-0000-4000-8000-000000000001',
        'quantity', 2,
        'note', 'Origin receipt',
        'line_id', '8b000000-0000-4000-8000-000000000011',
        'batch_id', '8b000000-0000-4000-8000-000000000012'
      ))
    )
  ))) -> 'results' -> 0 ->> 'status'),
  'duplicate',
  'retrying a committed administrator receipt does not apply a second stock effect'
);
select is(
  (select public.sync_android_push(jsonb_build_array(jsonb_build_object(
    'event_id', '8b000000-0000-4000-8000-000000000002',
    'type', 'attendance_clock_in',
    'actor_profile_id', '3b000000-0000-4000-8000-000000000001',
    'device_id', '5b000000-0000-4000-8000-000000000012',
    'generation', 1,
    'device_seq', 2,
    'payload_version', 2,
    'schema_version', 1,
    'created_at', '2026-12-27T00:01:00Z',
    'payload', jsonb_build_object('employee_id', '4b000000-0000-4000-8000-000000000001')
  ))) -> 'results' -> 0 ->> 'reason'),
  'forbidden_event',
  'administrator Android origin refuses attendance events'
);
select is(
  (select public.sync_declare_queue(jsonb_build_object(
    'generation', 1,
    'declaration_seq', 1,
    'business_date', '2026-12-27',
    'close_attempt', 0,
    'last_applied_seq', 1,
    'last_acked_seq', 1,
    'pending_count', 0,
    'rejected_count', 0,
    'held_count', 0,
    'conflict_count', 0
  )) ->> 'ok'),
  'true',
  'an origin-enabled administrator phone can declare queue state'
);
select is((select public.sync_business_status('2026-12-27') ->> 'business_date'), '2026-12-27', 'an origin-enabled administrator phone can read business status');

reset role;
select is((select quantity from public.stock_balances where product_id = '6b000000-0000-4000-8000-000000000001'), 8::bigint, 'the authorized receipt increased counted stock once');

select pg_temp.as_user('2b000000-0000-4000-8000-000000000013');
select throws_ok($$select public.sync_android_push('[]'::jsonb)$$, 'P0001', 'origin_disabled', 'an origin-disabled staff phone cannot push');
select throws_ok(
  $$select public.sync_declare_queue(jsonb_build_object(
    'generation', 1, 'declaration_seq', 1, 'business_date', '2026-12-27', 'close_attempt', 0,
    'last_applied_seq', 0, 'last_acked_seq', 0, 'pending_count', 0, 'rejected_count', 0, 'held_count', 0, 'conflict_count', 0
  ))$$,
  '42501',
  'device_unauthorized',
  'staff Android cannot declare queue state'
);
select is((select public.sync_staff_android_dataset() ->> 'dataset'), 'staff_android', 'staff Android can still retrieve the staff dataset');

reset role;
select pg_temp.as_user('2b000000-0000-4000-8000-000000000014');
select throws_ok($$select public.sync_admin_android_dataset()$$, '42501', 'device_unauthorized', 'a disabled administrator phone cannot retrieve the dataset');
select throws_ok($$select public.sync_android_push('[]'::jsonb)$$, '42501', 'device_unauthorized', 'a disabled administrator phone cannot push');

reset role;
select pg_temp.as_user('2b000000-0000-4000-8000-000000000015');
select throws_ok($$select public.sync_admin_android_dataset()$$, '42501', 'device_unauthorized', 'a revoked administrator phone cannot retrieve the dataset');
select is((select public.sync_device_access_status() ->> 'reason'), 'revoked', 'a revoked administrator phone can still learn that it is revoked');

reset role;
select pg_temp.as_user('2b000000-0000-4000-8000-000000000016');
select throws_ok($$select public.sync_admin_android_dataset()$$, '42501', 'device_unauthorized', 'an unapproved phone cannot retrieve the administrator dataset');

reset role;
select pg_temp.as_user('2b000000-0000-4000-8000-000000000017');
select throws_ok($$select public.sync_admin_android_dataset()$$, '42501', 'device_unauthorized', 'an incorrectly bound administrator phone is refused');

reset role;
select pg_temp.as_user('2b000000-0000-4000-8000-000000000018');
select is((select public.sync_snapshot() ->> 'device_id'), '5b000000-0000-4000-8000-000000000018', 'the Windows kiosk snapshot remains available');
select is((select public.sync_push('[]'::jsonb) ->> 'ok'), 'true', 'the Windows kiosk push path remains available');

reset role;
select lives_ok(
  $$update public.kiosk_devices set origin_enabled = true where id = '5b000000-0000-4000-8000-000000000013'$$,
  'staff Android origin can be enabled on an active bound staff phone'
);
select is((select schema_version from public.app_compatibility where id = 1), 1, 'schema_version remains 1');

select * from finish();
rollback;
