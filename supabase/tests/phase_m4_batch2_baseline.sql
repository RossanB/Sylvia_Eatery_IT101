begin;

select no_plan();

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
) values
  ('00000000-0000-4000-8000-000000000000', '2b200000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'b2-base-admin@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2b200000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'b2-base-staff@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2b200000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'b2-base-kiosk-a@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2b200000-0000-4000-8000-000000000004', 'authenticated', 'authenticated', 'b2-base-kiosk-b@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '');

insert into public.profiles (id, auth_user_id, role, display_name) values
  ('3b200000-0000-4000-8000-000000000001', '2b200000-0000-4000-8000-000000000001', 'admin', 'Batch 2 baseline owner'),
  ('3b200000-0000-4000-8000-000000000002', '2b200000-0000-4000-8000-000000000002', 'staff', 'Batch 2 baseline cashier');
insert into public.employees (id, profile_id) values
  ('4b200000-0000-4000-8000-000000000001', '3b200000-0000-4000-8000-000000000001'),
  ('4b200000-0000-4000-8000-000000000002', '3b200000-0000-4000-8000-000000000002');
insert into public.kiosk_devices (id, auth_user_id, label, device_class, activation_state, origin_enabled) values
  ('5b200000-0000-4000-8000-000000000003', '2b200000-0000-4000-8000-000000000003', 'Batch 2 baseline kiosk A', 'windows_kiosk', 'active', true),
  ('5b200000-0000-4000-8000-000000000004', '2b200000-0000-4000-8000-000000000004', 'Batch 2 baseline kiosk B', 'windows_kiosk', 'active', true);

select set_config('app.stock_write', 'on', true);
insert into public.products (id, sku, status, name, source_label, base_unit, location_id, record_version)
values
  ('6b200000-0000-4000-8000-000000000001', 'SYL-00801', 'active', 'Batch 2 unknown plus', 'Batch 2 unknown plus', 'piece', '10000000-0000-4000-8000-000000000001', 1),
  ('6b200000-0000-4000-8000-000000000002', 'SYL-00802', 'active', 'Batch 2 unknown minus', 'Batch 2 unknown minus', 'piece', '10000000-0000-4000-8000-000000000001', 1),
  ('6b200000-0000-4000-8000-000000000003', 'SYL-00803', 'active', 'Batch 2 history only', 'Batch 2 history only', 'piece', '10000000-0000-4000-8000-000000000001', 1),
  ('6b200000-0000-4000-8000-000000000004', 'SYL-00804', 'active', 'Batch 2 counted zero', 'Batch 2 counted zero', 'piece', '10000000-0000-4000-8000-000000000001', 1);
insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision) values
  ('6b200000-0000-4000-8000-000000000001', null, false, 0),
  ('6b200000-0000-4000-8000-000000000002', null, false, 0),
  ('6b200000-0000-4000-8000-000000000003', null, false, 0),
  ('6b200000-0000-4000-8000-000000000004', 0, true, 1);
insert into public.stock_batches (id, product_id, quantity)
values ('7b200000-0000-4000-8000-000000000004', '6b200000-0000-4000-8000-000000000004', 0);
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
    'actor_profile_id', '3b200000-0000-4000-8000-000000000002',
    'payload', payload
  )));
end $$;
grant execute on function pg_temp.push_stock(uuid, bigint, text, uuid, bigint, text, uuid) to authenticated;

select pg_temp.as_user('2b200000-0000-4000-8000-000000000001');
select is((select public.admin_file_adjustment('6b200000-0000-4000-8000-000000000001', 2, 'Unknown plus') ->> 'ok'), 'true', 'a positive adjustment can be filed against unknown stock');
select is((select public.admin_file_adjustment('6b200000-0000-4000-8000-000000000002', -1, 'Unknown minus') ->> 'ok'), 'true', 'a negative adjustment can be filed against unknown stock');
select is((select public.admin_file_adjustment('6b200000-0000-4000-8000-000000000004', 3, 'Zero plus') ->> 'ok'), 'true', 'a positive adjustment can be filed against counted zero');

reset role;
create temporary table b2_plus as select id as request_id from public.adjustment_requests where note = 'Unknown plus';
create temporary table b2_minus as select id as request_id from public.adjustment_requests where note = 'Unknown minus';
create temporary table b2_zero as select id as request_id from public.adjustment_requests where note = 'Zero plus';
grant select on b2_plus, b2_minus, b2_zero to authenticated;

select pg_temp.as_user('2b200000-0000-4000-8000-000000000003');
select is(
  (select pg_temp.push_stock('8b200000-0000-4000-8000-000000000001', 1, 'stock_receipt', '6b200000-0000-4000-8000-000000000001', 2, 'named unknown plus', (select request_id from b2_plus)) -> 'results' -> 0 ->> 'reason'),
  'needs_baseline',
  'a positive adjustment cannot complete while quantity is unknown'
);

reset role;
select is((select quantity from public.stock_balances where product_id = '6b200000-0000-4000-8000-000000000001'), null, 'the refused positive adjustment leaves quantity unknown');
select is((select has_baseline from public.stock_balances where product_id = '6b200000-0000-4000-8000-000000000001'), false, 'the refused positive adjustment does not establish a baseline');
select is((select status from public.adjustment_requests where id = (select request_id from b2_plus)), 'waiting', 'the refused positive adjustment leaves the request waiting');
select is((select applied_event_id from public.adjustment_requests where id = (select request_id from b2_plus)), null, 'the refused positive adjustment leaves the request unbound');
select is((select count(*)::integer from public.stock_movements where event_id = '8b200000-0000-4000-8000-000000000001'), 0, 'the refused positive adjustment writes no movement');
select is((select inventory_revision from public.stock_balances where product_id = '6b200000-0000-4000-8000-000000000001'), 0::bigint, 'the refused positive adjustment leaves revision unchanged');

select pg_temp.as_user('2b200000-0000-4000-8000-000000000001');
select is((select public.admin_void_sequence('5b200000-0000-4000-8000-000000000003', 1, 1, 'Release the unknown positive adjustment') ->> 'ok'), 'true', 'the unknown positive adjustment head can be voided');

reset role;
select pg_temp.as_user('2b200000-0000-4000-8000-000000000003');
select is(
  (select pg_temp.push_stock('8b200000-0000-4000-8000-000000000002', 2, 'stock_receipt', '6b200000-0000-4000-8000-000000000003', 5, 'ordinary pre-count receipt') -> 'results' -> 0 ->> 'status'),
  'applied',
  'an ordinary pre-baseline receipt still applies as history'
);

reset role;
select is((select affects_balance from public.stock_movements where event_id = '8b200000-0000-4000-8000-000000000002'), false, 'the ordinary pre-baseline receipt does not affect the balance');
select is((select quantity from public.stock_balances where product_id = '6b200000-0000-4000-8000-000000000003'), null, 'the ordinary pre-baseline receipt leaves quantity unknown');

select pg_temp.as_user('2b200000-0000-4000-8000-000000000004');
select is(
  (select pg_temp.push_stock('8b200000-0000-4000-8000-000000000003', 1, 'stock_damage', '6b200000-0000-4000-8000-000000000002', 1, 'named unknown minus', (select request_id from b2_minus)) -> 'results' -> 0 ->> 'reason'),
  'needs_baseline',
  'a negative adjustment cannot complete while quantity is unknown'
);

reset role;
select is((select status from public.adjustment_requests where id = (select request_id from b2_minus)), 'waiting', 'the refused negative adjustment leaves the request waiting');
select is((select count(*)::integer from public.stock_movements where event_id = '8b200000-0000-4000-8000-000000000003'), 0, 'the refused negative adjustment writes no movement');

select pg_temp.as_user('2b200000-0000-4000-8000-000000000001');
select is((select public.admin_void_sequence('5b200000-0000-4000-8000-000000000004', 1, 1, 'Release the unknown negative adjustment') ->> 'ok'), 'true', 'the unknown negative adjustment head can be voided');

reset role;
select pg_temp.as_user('2b200000-0000-4000-8000-000000000004');
select is(
  (select pg_temp.push_stock('8b200000-0000-4000-8000-000000000004', 2, 'stock_receipt', '6b200000-0000-4000-8000-000000000004', 3, 'counted zero plus', (select request_id from b2_zero)) -> 'results' -> 0 ->> 'status'),
  'applied',
  'counted zero is a real baseline and can receive a matching adjustment'
);

reset role;
select is((select quantity from public.stock_balances where product_id = '6b200000-0000-4000-8000-000000000004'), 3::bigint, 'the counted-zero adjustment changes quantity');
select is((select applied_event_id from public.adjustment_requests where id = (select request_id from b2_zero)), '8b200000-0000-4000-8000-000000000004'::uuid, 'the counted-zero adjustment binds the request');
select is((select affects_balance from public.stock_movements where event_id = '8b200000-0000-4000-8000-000000000004'), true, 'the counted-zero adjustment writes a balance-changing movement');

select pg_temp.as_user('2b200000-0000-4000-8000-000000000003');
select is(
  (select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '8b200000-0000-4000-8000-000000000005',
    'generation', 1, 'device_seq', 3, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-21T00:00:00Z',
    'type', 'stock_opening', 'actor_profile_id', '3b200000-0000-4000-8000-000000000002',
    'payload', jsonb_build_object('product_id', '6b200000-0000-4000-8000-000000000001', 'counted', 4, 'confirm_zero', false)
  ))) -> 'results' -> 0 ->> 'status'),
  'applied',
  'a legitimate opening can establish the missing baseline'
);

reset role;
select is((select quantity from public.stock_balances where product_id = '6b200000-0000-4000-8000-000000000001'), 4::bigint, 'the opening sets the counted quantity');
select is((select has_baseline from public.stock_balances where product_id = '6b200000-0000-4000-8000-000000000001'), true, 'the opening establishes the baseline');

select pg_temp.as_user('2b200000-0000-4000-8000-000000000003');
select is(
  (select pg_temp.push_stock('8b200000-0000-4000-8000-000000000006', 4, 'stock_receipt', '6b200000-0000-4000-8000-000000000001', 2, 'after opening', (select request_id from b2_plus)) -> 'results' -> 0 ->> 'status'),
  'applied',
  'the matching adjustment applies after a legitimate baseline'
);
select is(
  (select pg_temp.push_stock('8b200000-0000-4000-8000-000000000006', 4, 'stock_receipt', '6b200000-0000-4000-8000-000000000001', 2, 'after opening', (select request_id from b2_plus)) -> 'results' -> 0 ->> 'status'),
  'duplicate',
  'a retry of the winning post-baseline adjustment does not apply twice'
);

reset role;
select is((select quantity from public.stock_balances where product_id = '6b200000-0000-4000-8000-000000000001'), 6::bigint, 'the post-baseline adjustment changes quantity once');
select is((select applied_event_id from public.adjustment_requests where id = (select request_id from b2_plus)), '8b200000-0000-4000-8000-000000000006'::uuid, 'the post-baseline adjustment binds the original request');

select pg_temp.as_user('2b200000-0000-4000-8000-000000000004');
select is(
  (select pg_temp.push_stock('8b200000-0000-4000-8000-000000000007', 3, 'stock_receipt', '6b200000-0000-4000-8000-000000000001', 2, 'competing after opening', (select request_id from b2_plus)) -> 'results' -> 0 ->> 'reason'),
  'adjustment_already_applied',
  'a competing device cannot apply the same post-baseline request'
);

reset role;
select is((select quantity from public.stock_balances where product_id = '6b200000-0000-4000-8000-000000000001'), 6::bigint, 'the competing post-baseline apply does not change quantity again');

select * from finish();
rollback;
