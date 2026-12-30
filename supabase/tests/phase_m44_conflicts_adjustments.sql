begin;

select no_plan();

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
) values
  ('00000000-0000-4000-8000-000000000000', '2a000000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'm44-admin@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2a000000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'm44-staff@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2a000000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'm44-kiosk-a@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2a000000-0000-4000-8000-000000000004', 'authenticated', 'authenticated', 'm44-kiosk-b@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '');

insert into public.profiles (id, auth_user_id, role, display_name) values
  ('3a000000-0000-4000-8000-000000000001', '2a000000-0000-4000-8000-000000000001', 'admin', 'M4.4 owner'),
  ('3a000000-0000-4000-8000-000000000002', '2a000000-0000-4000-8000-000000000002', 'staff', 'M4.4 cashier');
insert into public.employees (id, profile_id) values
  ('4a000000-0000-4000-8000-000000000001', '3a000000-0000-4000-8000-000000000001'),
  ('4a000000-0000-4000-8000-000000000002', '3a000000-0000-4000-8000-000000000002');
insert into public.kiosk_devices (id, auth_user_id, label, device_class, activation_state, origin_enabled) values
  ('5a000000-0000-4000-8000-000000000003', '2a000000-0000-4000-8000-000000000003', 'M4.4 kiosk A', 'windows_kiosk', 'active', true),
  ('5a000000-0000-4000-8000-000000000004', '2a000000-0000-4000-8000-000000000004', 'M4.4 kiosk B', 'windows_kiosk', 'active', true);

select set_config('app.stock_write', 'on', true);
insert into public.products (id, sku, status, name, source_label, base_unit, location_id, record_version)
values
  ('6a000000-0000-4000-8000-000000000001', 'SYL-00781', 'active', 'M4.4 crackers', 'M4.4 crackers', 'piece', '10000000-0000-4000-8000-000000000001', 1),
  ('6a000000-0000-4000-8000-000000000002', 'SYL-00782', 'active', 'M4.4 retry crackers', 'M4.4 retry crackers', 'piece', '10000000-0000-4000-8000-000000000001', 1),
  ('6a000000-0000-4000-8000-000000000003', 'SYL-00783', 'active', 'M4.4 adjust crackers', 'M4.4 adjust crackers', 'piece', '10000000-0000-4000-8000-000000000001', 1);
insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision) values
  ('6a000000-0000-4000-8000-000000000001', 5, true, 1),
  ('6a000000-0000-4000-8000-000000000002', 5, true, 1),
  ('6a000000-0000-4000-8000-000000000003', 5, true, 1);
insert into public.stock_batches (id, product_id, quantity) values
  ('7a000000-0000-4000-8000-000000000001', '6a000000-0000-4000-8000-000000000001', 5),
  ('7a000000-0000-4000-8000-000000000002', '6a000000-0000-4000-8000-000000000002', 5),
  ('7a000000-0000-4000-8000-000000000003', '6a000000-0000-4000-8000-000000000003', 5);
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

create function pg_temp.push_damage(
  p_event uuid,
  p_seq bigint,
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
    'type', 'stock_damage',
    'actor_profile_id', '3a000000-0000-4000-8000-000000000002',
    'payload', payload
  )));
end $$;
grant execute on function pg_temp.push_damage(uuid, bigint, uuid, bigint, text, uuid) to authenticated;

select pg_temp.as_user('2a000000-0000-4000-8000-000000000003');
select is(
  (select pg_temp.push_damage('8a000000-0000-4000-8000-000000000001', 1, '6a000000-0000-4000-8000-000000000001', 5, 'first removal') -> 'results' -> 0 ->> 'status'),
  'applied',
  'the first valid oversell commit applies'
);

reset role;
select pg_temp.as_user('2a000000-0000-4000-8000-000000000004');
select is(
  (select pg_temp.push_damage('8a000000-0000-4000-8000-000000000002', 1, '6a000000-0000-4000-8000-000000000001', 5, 'second removal') -> 'results' -> 0 ->> 'reason'),
  'batch_cannot_absorb',
  'the later unabsorbable removal is rejected'
);
select throws_ok(
  $$select pg_temp.push_damage('8a000000-0000-4000-8000-000000000003', 2, '6a000000-0000-4000-8000-000000000001', 1, 'later queued')$$,
  'P0001',
  'missing_sequence',
  'a later queued event stays unapplied behind the rejected head'
);

reset role;
select is((select quantity from public.stock_balances where product_id = '6a000000-0000-4000-8000-000000000001'), 0::bigint, 'quantity never goes negative after the race');
select is((select count(*)::integer from public.stock_conflicts where event_id = '8a000000-0000-4000-8000-000000000002' and status = 'open'), 1, 'the losing removal is retained as an open conflict');
select is((select last_applied_seq from public.kiosk_devices where id = '5a000000-0000-4000-8000-000000000004'), 0::bigint, 'the losing device sequence stays at the rejected head');

select pg_temp.as_user('2a000000-0000-4000-8000-000000000001');
select ok(
  (select jsonb_array_length(public.admin_stock_conflicts()) >= 1),
  'an administrator can read the retained conflict without raw SQL'
);
select is(
  (select public.admin_void_sequence('5a000000-0000-4000-8000-000000000004', 1, 1, 'Physical count is the truth') ->> 'ok'),
  'true',
  'an administrator can void the rejected head without resetting the device'
);

reset role;
select pg_temp.as_user('2a000000-0000-4000-8000-000000000004');
select is(
  (select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '8a000000-0000-4000-8000-000000000003',
    'generation', 1, 'device_seq', 2, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-21T00:00:00Z',
    'type', 'stock_receipt', 'actor_profile_id', '3a000000-0000-4000-8000-000000000002',
    'payload', jsonb_build_object('product_id', '6a000000-0000-4000-8000-000000000001', 'quantity', 1, 'note', 'later queued')
  ))) -> 'results' -> 0 ->> 'status'),
  'applied',
  'the later queued event applies once after the rejected head is voided'
);

reset role;
select is((select quantity from public.stock_balances where product_id = '6a000000-0000-4000-8000-000000000001'), 1::bigint, 'the later receipt applies once after recovery');

select pg_temp.as_user('2a000000-0000-4000-8000-000000000003');
select is(
  (select pg_temp.push_damage('8a000000-0000-4000-8000-000000000011', 2, '6a000000-0000-4000-8000-000000000002', 5, 'retry product first') -> 'results' -> 0 ->> 'status'),
  'applied',
  'the retry-product first removal applies'
);

reset role;
select pg_temp.as_user('2a000000-0000-4000-8000-000000000004');
select is(
  (select pg_temp.push_damage('8a000000-0000-4000-8000-000000000012', 3, '6a000000-0000-4000-8000-000000000002', 5, 'retry product second') -> 'results' -> 0 ->> 'reason'),
  'batch_cannot_absorb',
  'the retry-product second removal is rejected'
);

reset role;
select pg_temp.as_user('2a000000-0000-4000-8000-000000000003');
select is(
  (select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '8a000000-0000-4000-8000-000000000013',
    'generation', 1, 'device_seq', 3, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-21T00:00:00Z',
    'type', 'stock_receipt', 'actor_profile_id', '3a000000-0000-4000-8000-000000000002',
    'payload', jsonb_build_object('product_id', '6a000000-0000-4000-8000-000000000002', 'quantity', 5, 'note', 'later receipt')
  ))) -> 'results' -> 0 ->> 'status'),
  'applied',
  'a later receipt can increase stock after the oversell rejection'
);

reset role;
select pg_temp.as_user('2a000000-0000-4000-8000-000000000004');
select is(
  (select pg_temp.push_damage('8a000000-0000-4000-8000-000000000012', 3, '6a000000-0000-4000-8000-000000000002', 5, 'retry product second') -> 'results' -> 0 ->> 'reason'),
  'batch_cannot_absorb',
  'an unchanged oversell retry stays rejected after later stock arrives'
);
select is(
  (select pg_temp.push_damage('8a000000-0000-4000-8000-000000000012', 3, '6a000000-0000-4000-8000-000000000002', 5, 'note only') -> 'results' -> 0 ->> 'reason'),
  'batch_cannot_absorb',
  'a superficial note edit does not bypass retry authorization'
);

reset role;
select is((select quantity from public.stock_balances where product_id = '6a000000-0000-4000-8000-000000000002'), 5::bigint, 'the unauthorized retry does not change quantity');

select pg_temp.as_user('2a000000-0000-4000-8000-000000000001');
select is(
  (select public.admin_authorize_stock_retry('5a000000-0000-4000-8000-000000000004', 1, 3, 'Shelf still matches the refused removal') ->> 'ok'),
  'true',
  'an administrator can authorize the unchanged oversell retry'
);

reset role;
select pg_temp.as_user('2a000000-0000-4000-8000-000000000004');
select is(
  (select pg_temp.push_damage('8a000000-0000-4000-8000-000000000012', 3, '6a000000-0000-4000-8000-000000000002', 5, 'retry product second') -> 'results' -> 0 ->> 'status'),
  'applied',
  'the authorized unchanged retry applies once'
);

reset role;
select is((select quantity from public.stock_balances where product_id = '6a000000-0000-4000-8000-000000000002'), 0::bigint, 'the authorized retry changes quantity once');

select pg_temp.as_user('2a000000-0000-4000-8000-000000000001');
select is(
  (select public.admin_file_adjustment('6a000000-0000-4000-8000-000000000003', -2, 'Shelf was short') ->> 'ok'),
  'true',
  'an administrator can file an adjustment request'
);

reset role;
create temporary table m44_request as
select id as request_id from public.adjustment_requests where product_id = '6a000000-0000-4000-8000-000000000003';
grant select on m44_request to authenticated;
select is((select quantity from public.stock_balances where product_id = '6a000000-0000-4000-8000-000000000003'), 5::bigint, 'filing an adjustment does not change quantity');
select is((select status from public.adjustment_requests where id = (select request_id from m44_request)), 'waiting', 'the filed request stays waiting');

select pg_temp.as_user('2a000000-0000-4000-8000-000000000003');
select is(
  (select pg_temp.push_damage('8a000000-0000-4000-8000-000000000021', 4, '6a000000-0000-4000-8000-000000000003', 2, 'apply adjustment', (select request_id from m44_request)) -> 'results' -> 0 ->> 'status'),
  'applied',
  'the first named adjustment apply changes stock'
);

reset role;
select is((select quantity from public.stock_balances where product_id = '6a000000-0000-4000-8000-000000000003'), 3::bigint, 'the first adjustment apply changes quantity once');
select is((select applied_event_id from public.adjustment_requests where id = (select request_id from m44_request)), '8a000000-0000-4000-8000-000000000021'::uuid, 'the request is bound to the winning event');

select pg_temp.as_user('2a000000-0000-4000-8000-000000000004');
select is(
  (select pg_temp.push_damage('8a000000-0000-4000-8000-000000000022', 4, '6a000000-0000-4000-8000-000000000003', 2, 'second apply', (select request_id from m44_request)) -> 'results' -> 0 ->> 'reason'),
  'adjustment_already_applied',
  'a second device cannot apply the same adjustment request'
);

reset role;
select is((select quantity from public.stock_balances where product_id = '6a000000-0000-4000-8000-000000000003'), 3::bigint, 'the second adjustment apply does not change quantity again');

select pg_temp.as_user('2a000000-0000-4000-8000-000000000003');
select is(
  (select pg_temp.push_damage('8a000000-0000-4000-8000-000000000021', 4, '6a000000-0000-4000-8000-000000000003', 2, 'apply adjustment', (select request_id from m44_request)) -> 'results' -> 0 ->> 'status'),
  'duplicate',
  'a retry of the winning adjustment event does not apply twice'
);

reset role;
select is((select quantity from public.stock_balances where product_id = '6a000000-0000-4000-8000-000000000003'), 3::bigint, 'the winning retry leaves quantity unchanged');

select pg_temp.as_user('2a000000-0000-4000-8000-000000000001');
select is(
  (select public.admin_file_adjustment('6a000000-0000-4000-8000-000000000003', -9, 'Too large') ->> 'ok'),
  'true',
  'a second adjustment request can be filed'
);

reset role;
create temporary table m44_failed as
select id as request_id from public.adjustment_requests where note = 'Too large';
grant select on m44_failed to authenticated;

select pg_temp.as_user('2a000000-0000-4000-8000-000000000003');
select is(
  (select pg_temp.push_damage('8a000000-0000-4000-8000-000000000023', 5, '6a000000-0000-4000-8000-000000000003', 9, 'failed apply', (select request_id from m44_failed)) -> 'results' -> 0 ->> 'reason'),
  'batch_cannot_absorb',
  'a failed adjustment movement is rejected'
);

reset role;
select is((select status from public.adjustment_requests where id = (select request_id from m44_failed)), 'waiting', 'a failed movement cannot mark the request applied');
select is((select applied_event_id from public.adjustment_requests where id = (select request_id from m44_failed)), null, 'a failed movement leaves the request unbound');
select is((select quantity from public.stock_balances where product_id = '6a000000-0000-4000-8000-000000000003'), 3::bigint, 'a failed adjustment movement leaves quantity unchanged');

select pg_temp.as_user('2a000000-0000-4000-8000-000000000001');
select is(
  (select public.admin_void_sequence('5a000000-0000-4000-8000-000000000003', 1, 5, 'Retry the failed adjustment after restock') ->> 'ok'),
  'true',
  'the failed adjustment head can be voided before a later successful retry'
);

reset role;
select pg_temp.as_user('2a000000-0000-4000-8000-000000000003');
select is(
  (select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '8a000000-0000-4000-8000-000000000024',
    'generation', 1, 'device_seq', 6, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-21T00:00:00Z',
    'type', 'stock_receipt', 'actor_profile_id', '3a000000-0000-4000-8000-000000000002',
    'payload', jsonb_build_object('product_id', '6a000000-0000-4000-8000-000000000003', 'quantity', 6, 'batch_id', '7a000000-0000-4000-8000-000000000003', 'note', 'restock before retry')
  ))) -> 'results' -> 0 ->> 'status'),
  'applied',
  'stock can be restored before a later successful adjustment retry'
);
select is(
  (select pg_temp.push_damage('8a000000-0000-4000-8000-000000000025', 7, '6a000000-0000-4000-8000-000000000003', 2, 'mismatched retry', (select request_id from m44_failed)) -> 'results' -> 0 ->> 'reason'),
  'adjustment_quantity_mismatch',
  'a removal of a different quantity cannot satisfy the original adjustment request'
);

reset role;
select is((select status from public.adjustment_requests where id = (select request_id from m44_failed)), 'waiting', 'a mismatched removal leaves the original request waiting');
select is((select applied_event_id from public.adjustment_requests where id = (select request_id from m44_failed)), null, 'a mismatched removal leaves the original request unbound');
select is((select quantity from public.stock_balances where product_id = '6a000000-0000-4000-8000-000000000003'), 9::bigint, 'a mismatched removal does not change quantity');

select pg_temp.as_user('2a000000-0000-4000-8000-000000000001');
select is(
  (select public.admin_void_sequence('5a000000-0000-4000-8000-000000000003', 1, 7, 'Release the mismatched adjustment removal') ->> 'ok'),
  'true',
  'the mismatched adjustment head can be voided before the matching removal'
);

reset role;
select pg_temp.as_user('2a000000-0000-4000-8000-000000000003');
select is(
  (select pg_temp.push_damage('8a000000-0000-4000-8000-000000000027', 8, '6a000000-0000-4000-8000-000000000003', 9, 'matching retry', (select request_id from m44_failed)) -> 'results' -> 0 ->> 'status'),
  'applied',
  'the matching removal of nine applies the original request'
);

reset role;
select is((select quantity from public.stock_balances where product_id = '6a000000-0000-4000-8000-000000000003'), 0::bigint, 'the matching removal leaves the restored quantity at zero');
select is((select applied_event_id from public.adjustment_requests where id = (select request_id from m44_failed)), '8a000000-0000-4000-8000-000000000027'::uuid, 'the matching removal binds the original request identity');

select pg_temp.as_user('2a000000-0000-4000-8000-000000000001');
select is(
  (select public.admin_void_sequence('5a000000-0000-4000-8000-000000000004', 1, 4, 'Release the refused second adjustment apply') ->> 'ok'),
  'true',
  'the refused second adjustment apply can be voided so later recovery can proceed'
);

reset role;
select pg_temp.as_user('2a000000-0000-4000-8000-000000000004');
select is(
  (select pg_temp.push_damage('8a000000-0000-4000-8000-000000000026', 5, '6a000000-0000-4000-8000-000000000003', 9, 'second retry', (select request_id from m44_failed)) -> 'results' -> 0 ->> 'reason'),
  'adjustment_already_applied',
  'a competing device cannot apply the retried request again'
);

reset role;
select is((select quantity from public.stock_balances where product_id = '6a000000-0000-4000-8000-000000000003'), 0::bigint, 'the retried request still changes inventory at most once');

select set_config('app.stock_write', 'on', true);
insert into public.products (id, sku, status, name, source_label, base_unit, location_id, record_version)
values ('6a000000-0000-4000-8000-000000000004', 'SYL-00784', 'active', 'M4.4 correction crackers', 'M4.4 correction crackers', 'piece', '10000000-0000-4000-8000-000000000001', 1);
insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision)
values ('6a000000-0000-4000-8000-000000000004', 3, true, 1);
insert into public.stock_batches (id, product_id, quantity)
values ('7a000000-0000-4000-8000-000000000004', '6a000000-0000-4000-8000-000000000004', 3);
select set_config('app.stock_write', 'off', true);

select pg_temp.as_user('2a000000-0000-4000-8000-000000000001');
select is(
  (select public.admin_void_sequence('5a000000-0000-4000-8000-000000000004', 1, 5, 'Release the refused competing retry') ->> 'ok'),
  'true',
  'the refused competing retry can be voided so later recovery can proceed'
);

reset role;
select pg_temp.as_user('2a000000-0000-4000-8000-000000000004');
select is(
  (select pg_temp.push_damage('8a000000-0000-4000-8000-000000000031', 6, '6a000000-0000-4000-8000-000000000004', 5, 'too much') -> 'results' -> 0 ->> 'reason'),
  'batch_cannot_absorb',
  'a correctable oversell is rejected and retained'
);
select is(
  (select pg_temp.push_damage('8a000000-0000-4000-8000-000000000031', 6, '6a000000-0000-4000-8000-000000000004', 2, 'corrected quantity') -> 'results' -> 0 ->> 'status'),
  'applied',
  'correcting the same event identity can apply a genuine quantity correction'
);

reset role;
select is((select quantity from public.stock_balances where product_id = '6a000000-0000-4000-8000-000000000004'), 1::bigint, 'the corrected removal changes quantity once');

select pg_temp.as_user('2a000000-0000-4000-8000-000000000004');
select throws_ok(
  $$select pg_temp.push_damage('8a000000-0000-4000-8000-000000000031', 7, '6a000000-0000-4000-8000-000000000004', 5, 'too much')$$,
  'P0001',
  'payload_conflict',
  'resending the old oversell payload after correction is a payload conflict'
);

select * from finish();
rollback;
