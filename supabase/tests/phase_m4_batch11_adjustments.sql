begin;

select no_plan();

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
) values
  ('00000000-0000-4000-8000-000000000000', '2c000000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'b11-adj-admin@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2c000000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'b11-adj-staff@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2c000000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'b11-adj-kiosk-a@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2c000000-0000-4000-8000-000000000004', 'authenticated', 'authenticated', 'b11-adj-kiosk-b@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '');

insert into public.profiles (id, auth_user_id, role, display_name) values
  ('3c000000-0000-4000-8000-000000000001', '2c000000-0000-4000-8000-000000000001', 'admin', 'Batch 1.1 owner'),
  ('3c000000-0000-4000-8000-000000000002', '2c000000-0000-4000-8000-000000000002', 'staff', 'Batch 1.1 cashier');
insert into public.employees (id, profile_id) values
  ('4c000000-0000-4000-8000-000000000001', '3c000000-0000-4000-8000-000000000001'),
  ('4c000000-0000-4000-8000-000000000002', '3c000000-0000-4000-8000-000000000002');
insert into public.kiosk_devices (id, auth_user_id, label, device_class, activation_state, origin_enabled) values
  ('5c000000-0000-4000-8000-000000000003', '2c000000-0000-4000-8000-000000000003', 'Batch 1.1 kiosk A', 'windows_kiosk', 'active', true),
  ('5c000000-0000-4000-8000-000000000004', '2c000000-0000-4000-8000-000000000004', 'Batch 1.1 kiosk B', 'windows_kiosk', 'active', true);

select set_config('app.stock_write', 'on', true);
insert into public.products (id, sku, status, name, source_label, base_unit, location_id, record_version)
values
  ('6c000000-0000-4000-8000-000000000001', 'SYL-00791', 'active', 'Batch 1.1 plus crackers', 'Batch 1.1 plus crackers', 'piece', '10000000-0000-4000-8000-000000000001', 1),
  ('6c000000-0000-4000-8000-000000000002', 'SYL-00792', 'active', 'Batch 1.1 minus crackers', 'Batch 1.1 minus crackers', 'piece', '10000000-0000-4000-8000-000000000001', 1),
  ('6c000000-0000-4000-8000-000000000003', 'SYL-00793', 'active', 'Batch 1.1 other crackers', 'Batch 1.1 other crackers', 'piece', '10000000-0000-4000-8000-000000000001', 1);
insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision) values
  ('6c000000-0000-4000-8000-000000000001', 4, true, 1),
  ('6c000000-0000-4000-8000-000000000002', 6, true, 1),
  ('6c000000-0000-4000-8000-000000000003', 6, true, 1);
insert into public.stock_batches (id, product_id, quantity) values
  ('7c000000-0000-4000-8000-000000000001', '6c000000-0000-4000-8000-000000000001', 4),
  ('7c000000-0000-4000-8000-000000000002', '6c000000-0000-4000-8000-000000000002', 6),
  ('7c000000-0000-4000-8000-000000000003', '6c000000-0000-4000-8000-000000000003', 6);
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

create function pg_temp.as_user(p_user uuid) returns void language plpgsql as $$
declare
  sid uuid;
begin
  sid := pg_temp.ensure_session(p_user);
  perform set_config('request.jwt.claim.sub', p_user::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated', 'session_id', sid)::text, true);
  execute 'set local role authenticated';
end $$;

create function pg_temp.push_stock(
  p_event uuid,
  p_seq bigint,
  p_type text,
  p_product uuid,
  p_qty bigint,
  p_note text,
  p_request uuid default null
) returns jsonb language plpgsql as $$
declare
  payload jsonb := jsonb_build_object('product_id', p_product, 'quantity', p_qty, 'note', p_note);
begin
  if p_request is not null then
    payload := payload || jsonb_build_object('request_id', p_request);
  end if;
  return public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', p_event,
    'generation', 1,
    'device_seq', p_seq,
    'payload_version', 1,
    'schema_version', 1,
    'created_at', '2026-12-21T00:00:00Z',
    'type', p_type,
    'actor_profile_id', '3c000000-0000-4000-8000-000000000002',
    'payload', payload
  )));
end $$;
grant execute on function pg_temp.push_stock(uuid, bigint, text, uuid, bigint, text, uuid) to authenticated;

select pg_temp.as_user('2c000000-0000-4000-8000-000000000001');
select is((select public.admin_file_adjustment('6c000000-0000-4000-8000-000000000001', 2, 'Count was short') ->> 'ok'), 'true', 'a positive adjustment can be filed');
select is((select public.admin_file_adjustment('6c000000-0000-4000-8000-000000000002', -3, 'Count was over') ->> 'ok'), 'true', 'a negative adjustment can be filed');

reset role;
create temporary table b11_plus as select id as request_id from public.adjustment_requests where note = 'Count was short';
create temporary table b11_minus as select id as request_id from public.adjustment_requests where note = 'Count was over';
grant select on b11_plus, b11_minus to authenticated;

select pg_temp.as_user('2c000000-0000-4000-8000-000000000003');
select is(
  (select pg_temp.push_stock('8c000000-0000-4000-8000-000000000001', 1, 'stock_damage', '6c000000-0000-4000-8000-000000000001', 2, 'wrong direction', (select request_id from b11_plus)) -> 'results' -> 0 ->> 'reason'),
  'adjustment_direction_mismatch',
  'an outbound movement cannot satisfy a positive adjustment'
);

reset role;
select is((select quantity from public.stock_balances where product_id = '6c000000-0000-4000-8000-000000000001'), 4::bigint, 'the wrong-direction positive apply leaves quantity unchanged');
select is((select status from public.adjustment_requests where id = (select request_id from b11_plus)), 'waiting', 'the wrong-direction positive apply leaves the request waiting');

select pg_temp.as_user('2c000000-0000-4000-8000-000000000001');
select is((select public.admin_void_sequence('5c000000-0000-4000-8000-000000000003', 1, 1, 'Release the wrong-direction apply') ->> 'ok'), 'true', 'the wrong-direction head can be voided');

reset role;
select pg_temp.as_user('2c000000-0000-4000-8000-000000000003');
select is(
  (select pg_temp.push_stock('8c000000-0000-4000-8000-000000000002', 2, 'stock_receipt', '6c000000-0000-4000-8000-000000000001', 1, 'wrong magnitude', (select request_id from b11_plus)) -> 'results' -> 0 ->> 'reason'),
  'adjustment_quantity_mismatch',
  'a receipt of a different quantity cannot satisfy the positive request'
);

reset role;
select pg_temp.as_user('2c000000-0000-4000-8000-000000000001');
select is((select public.admin_void_sequence('5c000000-0000-4000-8000-000000000003', 1, 2, 'Release the wrong-magnitude apply') ->> 'ok'), 'true', 'the wrong-magnitude head can be voided');

reset role;
select pg_temp.as_user('2c000000-0000-4000-8000-000000000003');
select is(
  (select pg_temp.push_stock('8c000000-0000-4000-8000-000000000003', 3, 'stock_receipt', '6c000000-0000-4000-8000-000000000003', 2, 'wrong product', (select request_id from b11_plus)) -> 'results' -> 0 ->> 'reason'),
  'adjustment_product_mismatch',
  'a movement for another product cannot satisfy the request'
);

reset role;
select pg_temp.as_user('2c000000-0000-4000-8000-000000000001');
select is((select public.admin_void_sequence('5c000000-0000-4000-8000-000000000003', 1, 3, 'Release the wrong-product apply') ->> 'ok'), 'true', 'the wrong-product head can be voided');

reset role;
select pg_temp.as_user('2c000000-0000-4000-8000-000000000003');
select is(
  (select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '8c000000-0000-4000-8000-000000000004',
    'generation', 1, 'device_seq', 4, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-21T00:00:00Z',
    'type', 'adjustment_decision', 'actor_profile_id', '3c000000-0000-4000-8000-000000000001',
    'payload', jsonb_build_object('request_id', (select request_id from b11_plus), 'accepted', true)
  ))) -> 'results' -> 0 ->> 'reason'),
  'adjustment_unapplied',
  'an accepted decision cannot complete an unapplied stock movement'
);

reset role;
select is((select status from public.adjustment_requests where id = (select request_id from b11_plus)), 'waiting', 'the unapplied accepted decision leaves the request waiting');

select pg_temp.as_user('2c000000-0000-4000-8000-000000000001');
select is((select public.admin_void_sequence('5c000000-0000-4000-8000-000000000003', 1, 4, 'Release the premature decision') ->> 'ok'), 'true', 'the premature decision head can be voided');

reset role;
select pg_temp.as_user('2c000000-0000-4000-8000-000000000003');
select is(
  (select pg_temp.push_stock('8c000000-0000-4000-8000-000000000005', 5, 'stock_receipt', '6c000000-0000-4000-8000-000000000001', 2, 'matching plus', (select request_id from b11_plus)) -> 'results' -> 0 ->> 'status'),
  'applied',
  'the matching inbound movement applies the positive request'
);
select is(
  (select pg_temp.push_stock('8c000000-0000-4000-8000-000000000005', 5, 'stock_receipt', '6c000000-0000-4000-8000-000000000001', 2, 'matching plus', (select request_id from b11_plus)) -> 'results' -> 0 ->> 'status'),
  'duplicate',
  'a retry of the winning positive apply does not apply twice'
);

reset role;
select is((select quantity from public.stock_balances where product_id = '6c000000-0000-4000-8000-000000000001'), 6::bigint, 'the positive adjustment changes quantity once');
select is((select applied_event_id from public.adjustment_requests where id = (select request_id from b11_plus)), '8c000000-0000-4000-8000-000000000005'::uuid, 'the positive request is bound to the winning event');

select pg_temp.as_user('2c000000-0000-4000-8000-000000000004');
select is(
  (select pg_temp.push_stock('8c000000-0000-4000-8000-000000000006', 1, 'stock_receipt', '6c000000-0000-4000-8000-000000000002', 3, 'inbound for minus', (select request_id from b11_minus)) -> 'results' -> 0 ->> 'reason'),
  'adjustment_direction_mismatch',
  'an inbound movement cannot satisfy a negative adjustment'
);

reset role;
select is((select quantity from public.stock_balances where product_id = '6c000000-0000-4000-8000-000000000002'), 6::bigint, 'the inbound negative apply leaves quantity unchanged');

select pg_temp.as_user('2c000000-0000-4000-8000-000000000001');
select is((select public.admin_void_sequence('5c000000-0000-4000-8000-000000000004', 1, 1, 'Release the inbound negative apply') ->> 'ok'), 'true', 'the inbound negative head can be voided');

reset role;
select pg_temp.as_user('2c000000-0000-4000-8000-000000000004');
select is(
  (select pg_temp.push_stock('8c000000-0000-4000-8000-000000000007', 2, 'stock_damage', '6c000000-0000-4000-8000-000000000002', 9, 'failed minus', (select request_id from b11_minus)) -> 'results' -> 0 ->> 'reason'),
  'adjustment_quantity_mismatch',
  'a failed oversized removal is refused before stock mutation when the quantity does not match'
);

reset role;
select is((select status from public.adjustment_requests where id = (select request_id from b11_minus)), 'waiting', 'the failed mismatched movement leaves the negative request waiting');

select pg_temp.as_user('2c000000-0000-4000-8000-000000000001');
select is((select public.admin_void_sequence('5c000000-0000-4000-8000-000000000004', 1, 2, 'Release the mismatched negative apply') ->> 'ok'), 'true', 'the mismatched negative head can be voided');

reset role;
select pg_temp.as_user('2c000000-0000-4000-8000-000000000004');
select is(
  (select pg_temp.push_stock('8c000000-0000-4000-8000-000000000008', 3, 'stock_damage', '6c000000-0000-4000-8000-000000000002', 3, 'matching minus', (select request_id from b11_minus)) -> 'results' -> 0 ->> 'status'),
  'applied',
  'the matching outbound movement applies the negative request'
);

reset role;
select is((select quantity from public.stock_balances where product_id = '6c000000-0000-4000-8000-000000000002'), 3::bigint, 'the negative adjustment changes quantity once');

select pg_temp.as_user('2c000000-0000-4000-8000-000000000003');
select is(
  (select pg_temp.push_stock('8c000000-0000-4000-8000-000000000009', 6, 'stock_damage', '6c000000-0000-4000-8000-000000000002', 3, 'competing minus', (select request_id from b11_minus)) -> 'results' -> 0 ->> 'reason'),
  'adjustment_already_applied',
  'a competing device cannot apply the same negative request'
);

reset role;
select is((select quantity from public.stock_balances where product_id = '6c000000-0000-4000-8000-000000000002'), 3::bigint, 'the competing apply does not change quantity again');

select pg_temp.as_user('2c000000-0000-4000-8000-000000000001');
select is((select public.admin_file_adjustment('6c000000-0000-4000-8000-000000000003', -9, 'Too large for the lot') ->> 'ok'), 'true', 'an oversized negative adjustment can be filed');

reset role;
create temporary table b11_failed as select id as request_id from public.adjustment_requests where note = 'Too large for the lot';
grant select on b11_failed to authenticated;

select pg_temp.as_user('2c000000-0000-4000-8000-000000000001');
select is((select public.admin_void_sequence('5c000000-0000-4000-8000-000000000003', 1, 6, 'Release the competing apply') ->> 'ok'), 'true', 'the competing apply head can be voided');

reset role;
select pg_temp.as_user('2c000000-0000-4000-8000-000000000003');
select is(
  (select pg_temp.push_stock('8c000000-0000-4000-8000-000000000010', 7, 'stock_damage', '6c000000-0000-4000-8000-000000000003', 9, 'failed matching minus', (select request_id from b11_failed)) -> 'results' -> 0 ->> 'reason'),
  'batch_cannot_absorb',
  'a matching removal that the lot cannot absorb is refused'
);

reset role;
select is((select status from public.adjustment_requests where id = (select request_id from b11_failed)), 'waiting', 'the failed matching movement leaves the request waiting');
select is((select applied_event_id from public.adjustment_requests where id = (select request_id from b11_failed)), null, 'the failed matching movement leaves the request unbound');
select is((select quantity from public.stock_balances where product_id = '6c000000-0000-4000-8000-000000000003'), 6::bigint, 'the failed matching movement leaves quantity unchanged');

select * from finish();
rollback;
