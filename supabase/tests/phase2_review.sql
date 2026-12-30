begin;

select no_plan();

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
) values
  ('00000000-0000-0000-0000-000000000000', '22000000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'review-staff@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-0000-0000-000000000000', '22000000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'review-admin@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-0000-0000-000000000000', '22000000-0000-4000-8000-000000000004', 'authenticated', 'authenticated', 'review-device@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '');

insert into public.profiles (id, auth_user_id, role, display_name) values
  ('32000000-0000-4000-8000-000000000002', '22000000-0000-4000-8000-000000000002', 'staff', 'Review cashier'),
  ('32000000-0000-4000-8000-000000000003', '22000000-0000-4000-8000-000000000003', 'admin', 'Review owner');
insert into public.employees (id, profile_id) values
  ('42000000-0000-4000-8000-000000000002', '32000000-0000-4000-8000-000000000002'),
  ('42000000-0000-4000-8000-000000000003', '32000000-0000-4000-8000-000000000003');
insert into public.kiosk_devices (id, auth_user_id, label, device_class, activation_state, origin_enabled) values
  ('52000000-0000-4000-8000-000000000001', '22000000-0000-4000-8000-000000000004', 'Review kiosk', 'windows_kiosk', 'active', true);

select set_config('app.stock_write', 'on', true);
insert into public.products (id, sku, status, name, source_label, base_unit, location_id, record_version) values
  ('62000000-0000-4000-8000-000000000001', 'SYL-00994', 'active', 'Review crackers', 'Review crackers', 'piece', '10000000-0000-4000-8000-000000000001', 1),
  ('62000000-0000-4000-8000-000000000002', 'SYL-00995', 'active', 'Review tea', 'Review tea', 'piece', '10000000-0000-4000-8000-000000000001', 1);
insert into public.stock_balances (product_id, quantity, has_baseline) values
  ('62000000-0000-4000-8000-000000000001', null, false),
  ('62000000-0000-4000-8000-000000000002', null, false);
select set_config('app.stock_write', 'off', true);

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

select set_config('request.jwt.claim.sub', '22000000-0000-4000-8000-000000000004', true);
select set_config('request.jwt.claims', json_build_object('sub', '22000000-0000-4000-8000-000000000004', 'role', 'authenticated', 'session_id', pg_temp.ensure_session('22000000-0000-4000-8000-000000000004'))::text, true);
set local role authenticated;

select is(
  (select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '82000000-0000-4000-8000-000000000001',
    'generation', 1, 'device_seq', 1, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-16T00:00:00Z',
    'type', 'stock_opening', 'actor_profile_id', '32000000-0000-4000-8000-000000000003',
    'device_id', '52000000-0000-4000-8000-000000000001',
    'payload', jsonb_build_object('product_id', '62000000-0000-4000-8000-000000000001', 'counted', 0, 'confirm_zero', false)
  ))) -> 'results' -> 0 ->> 'status'),
  'rejected',
  'a zero opening without confirmation is rejected'
);

reset role;
select is((select quantity from public.stock_balances where product_id = '62000000-0000-4000-8000-000000000001'), null, 'rejected opening does not set quantity');
select is((select quantity from public.stock_balances where product_id = '62000000-0000-4000-8000-000000000002'), null, 'a rejected count does not change another product');
select is((select count(*) from public.sync_rejections where device_seq = 1), 1::bigint, 'the rejected head is stored');
set local role authenticated;

select is(
  (select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '82000000-0000-4000-8000-000000000001',
    'generation', 1, 'device_seq', 1, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-16T00:00:00Z',
    'type', 'stock_opening', 'actor_profile_id', '32000000-0000-4000-8000-000000000003',
    'device_id', '52000000-0000-4000-8000-000000000001',
    'payload', jsonb_build_object('product_id', '62000000-0000-4000-8000-000000000001', 'counted', 0, 'confirm_zero', true)
  ))) -> 'results' -> 0 ->> 'status'),
  'applied',
  'the same event id and sequence can be corrected and retried'
);

reset role;
select is((select quantity from public.stock_balances where product_id = '62000000-0000-4000-8000-000000000001'), 0::bigint, 'confirmed zero is a real count');
select is((select quantity from public.stock_balances where product_id = '62000000-0000-4000-8000-000000000002'), null, 'the confirmed count stays on its own product');
select is((select count(*) from public.sync_rejections), 0::bigint, 'a corrected retry clears the rejection');
set local role authenticated;

select is(
  (select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '82000000-0000-4000-8000-000000000002',
    'generation', 1, 'device_seq', 2, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-16T00:00:00Z',
    'type', 'stock_count_adjustment', 'actor_profile_id', '32000000-0000-4000-8000-000000000002',
    'device_id', '52000000-0000-4000-8000-000000000001',
    'payload', jsonb_build_object('product_id', '62000000-0000-4000-8000-000000000001', 'counted', 2, 'inventory_revision', 1, 'confirm_zero', false)
  ))) -> 'results' -> 0 ->> 'status'),
  'applied',
  'a staff discrepancy is recorded'
);

reset role;
select is((select quantity from public.stock_balances where product_id = '62000000-0000-4000-8000-000000000001'), 0::bigint, 'a staff discrepancy does not change on hand');
select is((select status from public.count_submissions where product_id = '62000000-0000-4000-8000-000000000001' and counted = 2), 'pending', 'the discrepancy waits for an administrator');
set local role authenticated;

select is(
  (select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '82000000-0000-4000-8000-000000000003',
    'generation', 1, 'device_seq', 3, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-16T00:00:00Z',
    'type', 'stock_receipt', 'actor_profile_id', '32000000-0000-4000-8000-000000000002',
    'device_id', '52000000-0000-4000-8000-000000000001',
    'payload', jsonb_build_object('product_id', '62000000-0000-4000-8000-000000000001', 'quantity', 'nope')
  ))) -> 'results' -> 0 ->> 'reason'),
  'invalid_payload',
  'a malformed payload is rejected without a partial stock change'
);

reset role;
select is((select quantity from public.stock_balances where product_id = '62000000-0000-4000-8000-000000000001'), 0::bigint, 'the malformed receipt leaves the balance unchanged');
select set_config('request.jwt.claim.sub', '22000000-0000-4000-8000-000000000003', true);
select set_config('request.jwt.claims', json_build_object('sub', '22000000-0000-4000-8000-000000000003', 'role', 'authenticated', 'session_id', pg_temp.ensure_session('22000000-0000-4000-8000-000000000003'))::text, true);
set local role authenticated;

select is(
  (select public.admin_void_sequence('52000000-0000-4000-8000-000000000001', 1, 4, 'skip ahead') ->> 'error'),
  'void_not_head',
  'a void cannot skip ahead of the rejected head'
);
select is(
  (select public.admin_void_sequence('52000000-0000-4000-8000-000000000001', 1, 3, 'audited void') ->> 'ok')::boolean,
  true,
  'a void can retire the stored rejected head'
);
select is((select last_applied_seq from public.kiosk_devices where id = '52000000-0000-4000-8000-000000000001'), 3::bigint, 'the void advances only the rejected sequence');

select is(
  (select public.admin_save_closing('2026-12-16', '{}'::jsonb, 'closed') ->> 'error'),
  'Finish the required reviews before closing the day.',
  'closed status cannot bypass the checklist'
);

reset role;
insert into public.attendance_shifts (employee_id, clock_in_at) values ('42000000-0000-4000-8000-000000000002', now());
set local role authenticated;
select is(
  (select public.admin_save_closing('2026-12-16', jsonb_build_object(
    'posImported', true, 'importSkipped', false, 'skipReason', '',
    'pendingProductsNoted', true, 'spoilageNoted', true, 'shiftsChecked', true,
    'shiftException', false, 'shiftExceptionReason', '', 'backupNoted', true
  ), 'closed') ->> 'error'),
  'Finish the required reviews before closing the day.',
  'an open shift needs an exception reason'
);
select is(
  (select public.admin_save_closing('2026-12-16', jsonb_build_object(
    'posImported', true, 'importSkipped', false, 'skipReason', '',
    'pendingProductsNoted', true, 'spoilageNoted', true, 'shiftsChecked', true,
    'shiftException', true, 'shiftExceptionReason', 'Sample shift left open', 'backupNoted', true
  ), 'closed') ->> 'ok')::boolean,
  true,
  'a complete checklist can close the day'
);
select is((select sync_status from public.closing_days where business_date = '2026-12-16'), 'unsynced', 'closing does not mark synchronization');
select is(
  (select public.admin_save_closing('2026-12-16', '{}'::jsonb, 'open') ->> 'ok')::boolean,
  true,
  'reopen does not require the checklist'
);
select is((select day_status from public.closing_days where business_date = '2026-12-16'), 'open', 'reopen is explicit');

select is(
  (select public.admin_save_product(
    '62000000-0000-4000-8000-000000000002', 'Review tea renamed', 'Drinks', '', 1, 0, false
  ) ->> 'error'),
  'confirm_zero',
  'a zero price in a combined edit is refused'
);
select is((select name from public.products where id = '62000000-0000-4000-8000-000000000002'), 'Review tea', 'the refused price edit does not keep the new name');
select is(
  (select public.admin_save_product(
    '62000000-0000-4000-8000-000000000002', 'Review tea renamed', 'Drinks', '', 1, 2500, false
  ) ->> 'ok')::boolean,
  true,
  'name and price save together'
);
select is((select count(*) from public.price_history where product_id = '62000000-0000-4000-8000-000000000002'), 1::bigint, 'the combined edit writes one price history row');
select is((select count(*) from public.pos_update_tasks where product_id = '62000000-0000-4000-8000-000000000002'), 1::bigint, 'the combined edit creates one POS task');

select * from finish();
rollback;
