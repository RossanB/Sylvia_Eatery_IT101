begin;

select no_plan();

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
) values
  ('00000000-0000-4000-8000-000000000000', '2c000000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'item7-admin@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2c000000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'item7-staff@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2c000000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'item7-staff-b@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2c000000-0000-4000-8000-000000000011', 'authenticated', 'authenticated', 'item7-admin-phone@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2c000000-0000-4000-8000-000000000012', 'authenticated', 'authenticated', 'item7-staff-phone@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2c000000-0000-4000-8000-000000000013', 'authenticated', 'authenticated', 'item7-staff-b-phone@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2c000000-0000-4000-8000-000000000014', 'authenticated', 'authenticated', 'item7-disabled@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2c000000-0000-4000-8000-000000000015', 'authenticated', 'authenticated', 'item7-revoked@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2c000000-0000-4000-8000-000000000016', 'authenticated', 'authenticated', 'item7-stale@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2c000000-0000-4000-8000-000000000017', 'authenticated', 'authenticated', 'item7-kiosk@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '');

insert into public.profiles (id, auth_user_id, role, display_name) values
  ('3c000000-0000-4000-8000-000000000001', '2c000000-0000-4000-8000-000000000001', 'admin', 'Item 7 origin owner'),
  ('3c000000-0000-4000-8000-000000000002', '2c000000-0000-4000-8000-000000000002', 'staff', 'Item 7 origin cashier'),
  ('3c000000-0000-4000-8000-000000000003', '2c000000-0000-4000-8000-000000000003', 'staff', 'Item 7 other cashier');
insert into public.employees (id, profile_id) values
  ('4c000000-0000-4000-8000-000000000001', '3c000000-0000-4000-8000-000000000001'),
  ('4c000000-0000-4000-8000-000000000002', '3c000000-0000-4000-8000-000000000002'),
  ('4c000000-0000-4000-8000-000000000003', '3c000000-0000-4000-8000-000000000003');

insert into public.kiosk_devices (id, auth_user_id, label, device_class, activation_state, origin_enabled, bound_profile_id, bound_credential_epoch) values
  ('5c000000-0000-4000-8000-000000000011', '2c000000-0000-4000-8000-000000000011', 'Item 7 admin phone', 'admin_android', 'active', true, '3c000000-0000-4000-8000-000000000001', 1),
  ('5c000000-0000-4000-8000-000000000012', '2c000000-0000-4000-8000-000000000012', 'Item 7 staff phone', 'staff_android', 'active', true, '3c000000-0000-4000-8000-000000000002', 1),
  ('5c000000-0000-4000-8000-000000000013', '2c000000-0000-4000-8000-000000000013', 'Item 7 other staff phone', 'staff_android', 'active', true, '3c000000-0000-4000-8000-000000000003', 1),
  ('5c000000-0000-4000-8000-000000000014', '2c000000-0000-4000-8000-000000000014', 'Item 7 disabled staff phone', 'staff_android', 'disabled', false, '3c000000-0000-4000-8000-000000000002', 1),
  ('5c000000-0000-4000-8000-000000000015', '2c000000-0000-4000-8000-000000000015', 'Item 7 revoked staff phone', 'staff_android', 'disabled', false, '3c000000-0000-4000-8000-000000000002', 1),
  ('5c000000-0000-4000-8000-000000000016', '2c000000-0000-4000-8000-000000000016', 'Item 7 stale staff phone', 'staff_android', 'active', true, '3c000000-0000-4000-8000-000000000002', 1),
  ('5c000000-0000-4000-8000-000000000017', '2c000000-0000-4000-8000-000000000017', 'Item 7 kiosk', 'windows_kiosk', 'active', true, null, null);
update public.kiosk_devices set revoked_at = now() where id = '5c000000-0000-4000-8000-000000000015';
update public.kiosk_devices set bound_credential_epoch = 1 where id = '5c000000-0000-4000-8000-000000000016';

select set_config('app.stock_write', 'on', true);
insert into public.products (id, sku, status, name, source_label, base_unit, location_id, selling_price_centavos, barcode, record_version)
values
  ('6c000000-0000-4000-8000-000000000001', 'SYL-00971', 'active', 'Item 7 crackers', 'Item 7 crackers', 'piece', '10000000-0000-4000-8000-000000000001', 1500, '4800000000971', 1),
  ('6c000000-0000-4000-8000-000000000002', 'SYL-00972', 'active', 'Item 7 uncounted tea', 'Item 7 uncounted tea', 'piece', '10000000-0000-4000-8000-000000000001', null, null, 1),
  ('6c000000-0000-4000-8000-000000000003', null, 'draft', 'Item 7 draft soap', 'Item 7 draft soap', 'piece', '10000000-0000-4000-8000-000000000001', null, null, 1);
insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision)
values
  ('6c000000-0000-4000-8000-000000000001', 6, true, 1),
  ('6c000000-0000-4000-8000-000000000002', null, false, 0);
insert into public.stock_batches (id, product_id, quantity)
values ('7c000000-0000-4000-8000-000000000001', '6c000000-0000-4000-8000-000000000001', 6);
insert into public.product_costs (product_id, cost_centavos)
values ('6c000000-0000-4000-8000-000000000001', 400);
select set_config('app.stock_write', 'off', true);

insert into public.attendance_shifts (id, employee_id, clock_in_at, clock_out_at)
values ('8c000000-0000-4000-8000-000000000003', '4c000000-0000-4000-8000-000000000003', '2026-12-27T00:00:00Z', '2026-12-27T08:00:00Z');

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

create function pg_temp.staff_event(
  p_event uuid,
  p_seq bigint,
  p_type text,
  p_payload jsonb,
  p_actor uuid default '3c000000-0000-4000-8000-000000000002',
  p_device uuid default '5c000000-0000-4000-8000-000000000012'
) returns jsonb language sql as $$
  select jsonb_build_object(
    'event_id', p_event,
    'type', p_type,
    'actor_profile_id', p_actor,
    'device_id', p_device,
    'generation', 1,
    'device_seq', p_seq,
    'payload_version', 2,
    'schema_version', 1,
    'created_at', '2026-12-28T00:00:00Z',
    'payload', p_payload
  );
$$;

select pg_temp.as_user('2c000000-0000-4000-8000-000000000002');
select is((select public.android_person_session_status() ->> 'ok'), 'true', 'a current staff session is authorized on the operational phone');
select is((select public.hosted_session_status() ->> 'ok'), 'false', 'hosted staff sign-in stays refused');

reset role;
select pg_temp.as_user('2c000000-0000-4000-8000-000000000012');
select is((select public.sync_staff_android_dataset() ->> 'dataset'), 'staff_android', 'an origin-enabled staff phone retrieves the staff dataset');
select is((select public.sync_staff_android_dataset() ->> 'origin_enabled'), 'true', 'the staff dataset reports origin on');
select ok((select public.sync_staff_android_dataset()::text not like '%cost_centavos%'), 'the staff dataset omits cost fields');
select ok((select public.sync_staff_android_dataset()::text not like '%Item 7 draft soap%'), 'the staff dataset omits drafts');
select ok((select public.sync_staff_android_dataset()::text not like '%Item 7 other cashier%'), 'the staff dataset omits the other employee');
select ok((select public.sync_staff_android_dataset()::text like '%4800000000971%'), 'the staff dataset includes the typed barcode');
select ok((select public.sync_staff_android_dataset()::text like '%Not counted%'), 'the staff dataset keeps an uncounted product distinct');
select throws_ok($$select public.sync_admin_android_dataset()$$, '42501', 'device_unauthorized', 'a staff phone cannot retrieve the administrator dataset');
select throws_ok(
  $$select public.sync_declare_queue(jsonb_build_object(
    'generation', 1, 'declaration_seq', 1, 'business_date', '2026-12-28', 'close_attempt', 0,
    'last_applied_seq', 0, 'last_acked_seq', 0, 'pending_count', 0, 'rejected_count', 0, 'held_count', 0, 'conflict_count', 0
  ))$$,
  '42501',
  'device_unauthorized',
  'an origin-enabled staff phone cannot declare queue state'
);
select is((select public.sync_android_push('[]'::jsonb) ->> 'ok'), 'true', 'an origin-enabled staff phone can push an empty authorized batch');

select is(
  (select public.sync_android_push(jsonb_build_array(pg_temp.staff_event(
    '9c000000-0000-4000-8000-000000000001', 1, 'attendance_clock_in',
    jsonb_build_object(
      'employee_id', '4c000000-0000-4000-8000-000000000002',
      'shift_id', '8c000000-0000-4000-8000-000000000002',
      'occurred_at', '2026-12-28T01:00:00Z'
    )
  ))) -> 'results' -> 0 ->> 'status'),
  'applied',
  'staff Android origin can clock the bound employee in'
);
select is(
  (select public.sync_android_push(jsonb_build_array(pg_temp.staff_event(
    '9c000000-0000-4000-8000-000000000001', 1, 'attendance_clock_in',
    jsonb_build_object(
      'employee_id', '4c000000-0000-4000-8000-000000000002',
      'shift_id', '8c000000-0000-4000-8000-000000000002',
      'occurred_at', '2026-12-28T01:00:00Z'
    )
  ))) -> 'results' -> 0 ->> 'status'),
  'duplicate',
  'retrying a committed staff clock-in does not create a second shift'
);
select is(
  (select public.sync_android_push(jsonb_build_array(pg_temp.staff_event(
    '9c000000-0000-4000-8000-000000000003', 2, 'attendance_break_start',
    jsonb_build_object(
      'employee_id', '4c000000-0000-4000-8000-000000000002',
      'shift_id', '8c000000-0000-4000-8000-000000000002',
      'break_id', 'ac000000-0000-4000-8000-000000000002',
      'occurred_at', '2026-12-28T04:00:00Z'
    )
  ))) -> 'results' -> 0 ->> 'status'),
  'applied',
  'staff Android origin can start a break'
);
select is(
  (select public.sync_android_push(jsonb_build_array(pg_temp.staff_event(
    '9c000000-0000-4000-8000-000000000004', 3, 'attendance_break_end',
    jsonb_build_object(
      'employee_id', '4c000000-0000-4000-8000-000000000002',
      'shift_id', '8c000000-0000-4000-8000-000000000002',
      'break_id', 'ac000000-0000-4000-8000-000000000002',
      'occurred_at', '2026-12-28T04:30:00Z'
    )
  ))) -> 'results' -> 0 ->> 'status'),
  'applied',
  'staff Android origin can end a break'
);
select is(
  (select public.sync_android_push(jsonb_build_array(pg_temp.staff_event(
    '9c000000-0000-4000-8000-000000000005', 4, 'attendance_clock_out',
    jsonb_build_object(
      'employee_id', '4c000000-0000-4000-8000-000000000002',
      'shift_id', '8c000000-0000-4000-8000-000000000002',
      'occurred_at', '2026-12-28T09:00:00Z'
    )
  ))) -> 'results' -> 0 ->> 'status'),
  'applied',
  'staff Android origin can clock the bound employee out'
);
select is(
  (select public.sync_android_push(jsonb_build_array(pg_temp.staff_event(
    '9c000000-0000-4000-8000-000000000006', 5, 'attendance_clock_in',
    jsonb_build_object(
      'employee_id', '4c000000-0000-4000-8000-000000000002',
      'shift_id', '8c000000-0000-4000-8000-000000000022',
      'occurred_at', '2026-12-28T10:00:00Z'
    )
  ))) -> 'results' -> 0 ->> 'status'),
  'applied',
  'an unconfirmed completed shift does not block a later legitimate shift'
);

reset role;
select pg_temp.as_user('2c000000-0000-4000-8000-000000000013');
select is(
  (select public.sync_android_push(jsonb_build_array(pg_temp.staff_event(
    '9c000000-0000-4000-8000-000000000007', 1, 'attendance_clock_in',
    jsonb_build_object(
      'employee_id', '4c000000-0000-4000-8000-000000000002',
      'shift_id', '8c000000-0000-4000-8000-000000000032',
      'occurred_at', '2026-12-28T10:05:00Z'
    ),
    '3c000000-0000-4000-8000-000000000003',
    '5c000000-0000-4000-8000-000000000013'
  ))) -> 'results' -> 0 ->> 'reason'),
  'actor_mismatch',
  'staff Android origin cannot clock another employee in'
);
select is(
  (select public.sync_android_push(jsonb_build_array(pg_temp.staff_event(
    '9c000000-0000-4000-8000-000000000007', 1, 'attendance_clock_in',
    jsonb_build_object(
      'employee_id', '4c000000-0000-4000-8000-000000000003',
      'shift_id', '8c000000-0000-4000-8000-000000000033',
      'occurred_at', '2026-12-28T10:10:00Z'
    ),
    '3c000000-0000-4000-8000-000000000003',
    '5c000000-0000-4000-8000-000000000013'
  ))) -> 'results' -> 0 ->> 'status'),
  'applied',
  'the other staff phone can clock its own bound employee in'
);
select is(
  (select public.sync_android_push(jsonb_build_array(pg_temp.staff_event(
    '9c000000-0000-4000-8000-000000000009', 2, 'stock_manual_removal',
    jsonb_build_object('product_id', '6c000000-0000-4000-8000-000000000001', 'quantity', 1, 'note', 'no'),
    '3c000000-0000-4000-8000-000000000003',
    '5c000000-0000-4000-8000-000000000013'
  ))) -> 'results' -> 0 ->> 'reason'),
  'forbidden_event',
  'staff Android origin refuses an unauthorized removal'
);
select is(
  (select public.sync_android_push(jsonb_build_array(pg_temp.staff_event(
    '9c000000-0000-4000-8000-000000000009', 2, 'price_change',
    jsonb_build_object('product_id', '6c000000-0000-4000-8000-000000000001', 'centavos', 1600),
    '3c000000-0000-4000-8000-000000000003',
    '5c000000-0000-4000-8000-000000000013'
  ))) -> 'results' -> 0 ->> 'reason'),
  'forbidden_event',
  'staff Android origin refuses a selling-price change'
);
select is(
  (select public.sync_android_push(jsonb_build_array(pg_temp.staff_event(
    '9c000000-0000-4000-8000-000000000002', 2, 'attendance_clock_in',
    jsonb_build_object(
      'employee_id', '4c000000-0000-4000-8000-000000000003',
      'shift_id', '8c000000-0000-4000-8000-000000000034',
      'occurred_at', '2026-12-28T10:15:00Z'
    ),
    '3c000000-0000-4000-8000-000000000003',
    '5c000000-0000-4000-8000-000000000013'
  ))) -> 'results' -> 0 ->> 'reason'),
  'shift_open',
  'a second open staff shift is rejected'
);

reset role;
select pg_temp.as_user('2c000000-0000-4000-8000-000000000012');
select is(
  (select public.sync_android_push(jsonb_build_array(pg_temp.staff_event(
    '9c000000-0000-4000-8000-000000000010', 6, 'stock_receipt',
    jsonb_build_object(
      'lines', jsonb_build_array(jsonb_build_object(
        'product_id', '6c000000-0000-4000-8000-000000000001',
        'quantity', 2,
        'note', 'Staff receipt',
        'line_id', '9c000000-0000-4000-8000-000000000011',
        'batch_id', '9c000000-0000-4000-8000-000000000012'
      ))
    )
  ))) -> 'results' -> 0 ->> 'status'),
  'applied',
  'staff Android origin can receive stock'
);
select is(
  (select public.sync_android_push(jsonb_build_array(pg_temp.staff_event(
    '9c000000-0000-4000-8000-000000000010', 6, 'stock_receipt',
    jsonb_build_object(
      'lines', jsonb_build_array(jsonb_build_object(
        'product_id', '6c000000-0000-4000-8000-000000000001',
        'quantity', 2,
        'note', 'Staff receipt',
        'line_id', '9c000000-0000-4000-8000-000000000011',
        'batch_id', '9c000000-0000-4000-8000-000000000012'
      ))
    )
  ))) -> 'results' -> 0 ->> 'status'),
  'duplicate',
  'retrying a committed staff receipt does not apply a second stock effect'
);
select is(
  (select public.sync_android_push(jsonb_build_array(pg_temp.staff_event(
    '9c000000-0000-4000-8000-000000000013', 7, 'stock_damage',
    jsonb_build_object(
      'product_id', '6c000000-0000-4000-8000-000000000001',
      'quantity', 1,
      'note', 'Staff damage',
      'movement_id', '9c000000-0000-4000-8000-000000000014',
      'batch_id', '7c000000-0000-4000-8000-000000000001'
    )
  ))) -> 'results' -> 0 ->> 'status'),
  'applied',
  'staff Android origin can report damage'
);
select is(
  (select public.sync_android_push(jsonb_build_array(pg_temp.staff_event(
    '9c000000-0000-4000-8000-000000000015', 8, 'stock_count_adjustment',
    jsonb_build_object(
      'product_id', '6c000000-0000-4000-8000-000000000001',
      'counted', 4,
      'confirm_zero', false,
      'inventory_revision', 3,
      'submission_id', '9c000000-0000-4000-8000-000000000016',
      'decision', null
    )
  ))) -> 'results' -> 0 ->> 'status'),
  'applied',
  'a staff count that disagrees with known stock stays pending'
);
select is(
  (select public.sync_android_push(jsonb_build_array(pg_temp.staff_event(
    '9c000000-0000-4000-8000-000000000017', 9, 'stock_count_adjustment',
    jsonb_build_object(
      'product_id', '6c000000-0000-4000-8000-000000000001',
      'counted', 4,
      'confirm_zero', false,
      'inventory_revision', 3,
      'submission_id', '9c000000-0000-4000-8000-000000000018',
      'decision', 'approved',
      'movement_id', '9c000000-0000-4000-8000-000000000019',
      'batch_id', '7c000000-0000-4000-8000-000000000001'
    )
  ))) -> 'results' -> 0 ->> 'reason'),
  'forbidden_event',
  'staff Android origin cannot approve its own count discrepancy'
);

reset role;
select is((select quantity from public.stock_balances where product_id = '6c000000-0000-4000-8000-000000000001'), 7::bigint, 'the authorized staff receipt and damage changed counted stock once');
select is((select count(*) from public.attendance_shifts where employee_id = '4c000000-0000-4000-8000-000000000002'), 2::bigint, 'staff clock-in retries left two legitimate shifts');
select is((select status from public.count_submissions where id = '9c000000-0000-4000-8000-000000000016'), 'pending', 'the disagreed staff count remains pending administrator approval');
select is((select quantity from public.stock_balances where product_id = '6c000000-0000-4000-8000-000000000001'), 7::bigint, 'the pending staff count did not overwrite known stock');

select pg_temp.as_user('2c000000-0000-4000-8000-000000000001');
select is((select count(*) from public.attendance_shifts where employee_id = '4c000000-0000-4000-8000-000000000002'), 2::bigint, 'an administrator can read submitted staff attendance');

reset role;
select pg_temp.as_user('2c000000-0000-4000-8000-000000000011');
select is(
  (select public.sync_android_push(jsonb_build_array(jsonb_build_object(
    'event_id', '9c000000-0000-4000-8000-000000000020',
    'type', 'attendance_clock_in',
    'actor_profile_id', '3c000000-0000-4000-8000-000000000001',
    'device_id', '5c000000-0000-4000-8000-000000000011',
    'generation', 1,
    'device_seq', 1,
    'payload_version', 2,
    'schema_version', 1,
    'created_at', '2026-12-28T00:00:00Z',
    'payload', jsonb_build_object('employee_id', '4c000000-0000-4000-8000-000000000001', 'occurred_at', '2026-12-28T01:00:00Z')
  ))) -> 'results' -> 0 ->> 'reason'),
  'forbidden_event',
  'administrator Android origin still refuses attendance events'
);

reset role;
select pg_temp.as_user('2c000000-0000-4000-8000-000000000014');
select throws_ok($$select public.sync_android_push('[]'::jsonb)$$, '42501', 'device_unauthorized', 'a disabled staff phone cannot push');
select throws_ok($$select public.sync_staff_android_dataset()$$, '42501', 'device_unauthorized', 'a disabled staff phone cannot retrieve the staff dataset');

reset role;
select pg_temp.as_user('2c000000-0000-4000-8000-000000000015');
select throws_ok($$select public.sync_android_push('[]'::jsonb)$$, '42501', 'device_unauthorized', 'a revoked staff phone cannot push');
select is((select public.sync_device_access_status() ->> 'reason'), 'revoked', 'a revoked staff phone can still learn that it is revoked');

reset role;
update public.profiles set credential_epoch = 2 where id = '3c000000-0000-4000-8000-000000000002';
select pg_temp.as_user('2c000000-0000-4000-8000-000000000016');
select throws_ok($$select public.sync_staff_android_dataset()$$, '42501', 'device_unauthorized', 'a stale staff credential cannot retrieve the staff dataset');
select is((select public.sync_device_access_status() ->> 'reason'), 'credential_stale', 'a stale staff phone learns that the credential is stale');

reset role;
select pg_temp.as_user('2c000000-0000-4000-8000-000000000017');
select is((select public.sync_snapshot() ->> 'device_id'), '5c000000-0000-4000-8000-000000000017', 'the Windows kiosk snapshot remains available');
select is((select public.sync_push('[]'::jsonb) ->> 'ok'), 'true', 'the Windows kiosk push path remains available');

reset role;
select lives_ok(
  $$update public.kiosk_devices set origin_enabled = true where id = '5c000000-0000-4000-8000-000000000012'$$,
  'staff Android origin can stay enabled on an active bound staff phone'
);
select is((select schema_version from public.app_compatibility where id = 1), 1, 'schema_version remains 1');

select * from finish();
rollback;
