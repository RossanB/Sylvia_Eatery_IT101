begin;

select no_plan();

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
) values
  ('00000000-0000-4000-8000-000000000000', '2b210000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'b2-aud-admin@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2b210000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'b2-aud-staff@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2b210000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'b2-aud-kiosk-a@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2b210000-0000-4000-8000-000000000004', 'authenticated', 'authenticated', 'b2-aud-kiosk-b@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '');

insert into public.profiles (id, auth_user_id, role, display_name) values
  ('3b210000-0000-4000-8000-000000000001', '2b210000-0000-4000-8000-000000000001', 'admin', 'Batch 2 audience owner'),
  ('3b210000-0000-4000-8000-000000000002', '2b210000-0000-4000-8000-000000000002', 'staff', 'Batch 2 audience cashier');
insert into public.employees (id, profile_id) values
  ('4b210000-0000-4000-8000-000000000001', '3b210000-0000-4000-8000-000000000001'),
  ('4b210000-0000-4000-8000-000000000002', '3b210000-0000-4000-8000-000000000002');
insert into public.kiosk_devices (id, auth_user_id, label, device_class, activation_state, origin_enabled) values
  ('5b210000-0000-4000-8000-000000000003', '2b210000-0000-4000-8000-000000000003', 'Batch 2 audience kiosk A', 'windows_kiosk', 'active', true),
  ('5b210000-0000-4000-8000-000000000004', '2b210000-0000-4000-8000-000000000004', 'Batch 2 audience kiosk B', 'windows_kiosk', 'active', true);

select set_config('app.stock_write', 'on', true);
insert into public.products (id, sku, status, name, source_label, base_unit, location_id, record_version)
values ('6b210000-0000-4000-8000-000000000001', 'SYL-00811', 'active', 'Batch 2 audience crackers', 'Batch 2 audience crackers', 'piece', '10000000-0000-4000-8000-000000000001', 1);
insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision)
values ('6b210000-0000-4000-8000-000000000001', 8, true, 1);
insert into public.stock_batches (id, product_id, quantity)
values ('7b210000-0000-4000-8000-000000000001', '6b210000-0000-4000-8000-000000000001', 8);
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
  p_qty bigint,
  p_note text,
  p_request uuid
) returns jsonb language plpgsql as $$
begin
  return public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', p_event,
    'generation', 1,
    'device_seq', p_seq,
    'payload_version', 1,
    'schema_version', 1,
    'created_at', '2026-12-21T00:00:00Z',
    'type', p_type,
    'actor_profile_id', '3b210000-0000-4000-8000-000000000002',
    'payload', jsonb_build_object(
      'product_id', '6b210000-0000-4000-8000-000000000001',
      'quantity', p_qty,
      'note', p_note,
      'request_id', p_request
    )
  )));
end $$;
grant execute on function pg_temp.push_stock(uuid, bigint, text, bigint, text, uuid) to authenticated;

select pg_temp.as_user('2b210000-0000-4000-8000-000000000001');
select is((select public.admin_file_adjustment('6b210000-0000-4000-8000-000000000001', 2, 'Broadcast audience') ->> 'ok'), 'true', 'a broadcast adjustment can still be filed');

reset role;
create temporary table b2_broadcast as select id as request_id from public.adjustment_requests where note = 'Broadcast audience';
grant select on b2_broadcast to authenticated;

insert into public.adjustment_requests (id, product_id, quantity_delta, note, status)
values
  ('9b210000-0000-4000-8000-000000000001', '6b210000-0000-4000-8000-000000000001', -1, 'Targeted audience', 'waiting'),
  ('9b210000-0000-4000-8000-000000000002', '6b210000-0000-4000-8000-000000000001', 1, 'Missing audience', 'waiting'),
  ('9b210000-0000-4000-8000-000000000003', '6b210000-0000-4000-8000-000000000001', 1, 'Contradictory audience', 'waiting');

insert into public.sync_commands (id, cursor, command_type, payload, payload_version, audience_device_id)
values (
  '8b210000-0000-4000-8000-000000000010',
  (select next_cursor from public.sync_command_counter),
  'adjustment_request',
  jsonb_build_object('request_id', '9b210000-0000-4000-8000-000000000001', 'product_id', '6b210000-0000-4000-8000-000000000001', 'quantity_delta', -1, 'note', 'Targeted audience'),
  1,
  '5b210000-0000-4000-8000-000000000003'
);
update public.sync_command_counter set next_cursor = next_cursor + 1 where id = 1;

insert into public.sync_commands (id, cursor, command_type, payload, payload_version, audience_device_id)
values
  (
    '8b210000-0000-4000-8000-000000000011',
    (select next_cursor from public.sync_command_counter),
    'adjustment_request',
    jsonb_build_object('request_id', '9b210000-0000-4000-8000-000000000003', 'product_id', '6b210000-0000-4000-8000-000000000001', 'quantity_delta', 1, 'note', 'Contradictory audience'),
    1,
    null
  ),
  (
    '8b210000-0000-4000-8000-000000000012',
    (select next_cursor + 1 from public.sync_command_counter),
    'adjustment_request',
    jsonb_build_object('request_id', '9b210000-0000-4000-8000-000000000003', 'product_id', '6b210000-0000-4000-8000-000000000001', 'quantity_delta', 1, 'note', 'Contradictory audience'),
    1,
    '5b210000-0000-4000-8000-000000000003'
  );
update public.sync_command_counter set next_cursor = next_cursor + 2 where id = 1;

select pg_temp.as_user('2b210000-0000-4000-8000-000000000003');
select is(
  (select count(*)::integer from jsonb_array_elements(public.sync_snapshot() -> 'adjustments') item where item ->> 'id' = (select request_id::text from b2_broadcast)),
  1,
  'the intended kiosk snapshot includes a broadcast adjustment'
);
select is(
  (select count(*)::integer from jsonb_array_elements(public.sync_snapshot() -> 'adjustments') item where item ->> 'id' = '9b210000-0000-4000-8000-000000000001'),
  1,
  'the intended kiosk snapshot includes its targeted adjustment'
);
select is(
  (select count(*)::integer from jsonb_array_elements(public.sync_snapshot() -> 'adjustments') item where item ->> 'id' = '9b210000-0000-4000-8000-000000000002'),
  0,
  'missing audience evidence is withheld from the intended kiosk snapshot'
);
select is(
  (select count(*)::integer from jsonb_array_elements(public.sync_snapshot() -> 'adjustments') item where item ->> 'id' = '9b210000-0000-4000-8000-000000000003'),
  0,
  'contradictory audience evidence is withheld from the intended kiosk snapshot'
);

reset role;
select pg_temp.as_user('2b210000-0000-4000-8000-000000000004');
select is(
  (select count(*)::integer from jsonb_array_elements(public.sync_snapshot() -> 'adjustments') item where item ->> 'id' = (select request_id::text from b2_broadcast)),
  1,
  'the unintended kiosk snapshot still includes a broadcast adjustment'
);
select is(
  (select count(*)::integer from jsonb_array_elements(public.sync_snapshot() -> 'adjustments') item where item ->> 'id' = '9b210000-0000-4000-8000-000000000001'),
  0,
  'the unintended kiosk snapshot omits a targeted adjustment'
);
select is(
  (select pg_temp.push_stock('8b210000-0000-4000-8000-000000000001', 1, 'stock_damage', 1, 'known targeted request', '9b210000-0000-4000-8000-000000000001') -> 'results' -> 0 ->> 'reason'),
  'adjustment_audience_mismatch',
  'an unintended kiosk cannot apply a known targeted request'
);

reset role;
select is((select quantity from public.stock_balances where product_id = '6b210000-0000-4000-8000-000000000001'), 8::bigint, 'the unintended apply leaves quantity unchanged');
select is((select inventory_revision from public.stock_balances where product_id = '6b210000-0000-4000-8000-000000000001'), 1::bigint, 'the unintended apply leaves revision unchanged');
select is((select status from public.adjustment_requests where id = '9b210000-0000-4000-8000-000000000001'), 'waiting', 'the unintended apply leaves the targeted request waiting');
select is((select applied_event_id from public.adjustment_requests where id = '9b210000-0000-4000-8000-000000000001'), null, 'the unintended apply leaves the targeted request unbound');
select is((select count(*)::integer from public.stock_movements where event_id = '8b210000-0000-4000-8000-000000000001'), 0, 'the unintended apply writes no stock movement');

select pg_temp.as_user('2b210000-0000-4000-8000-000000000001');
select is((select public.admin_void_sequence('5b210000-0000-4000-8000-000000000004', 1, 1, 'Release the unintended targeted apply') ->> 'ok'), 'true', 'the unintended targeted apply head can be voided');

reset role;
select pg_temp.as_user('2b210000-0000-4000-8000-000000000004');
select is(
  (select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '8b210000-0000-4000-8000-000000000002',
    'generation', 1, 'device_seq', 2, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-21T00:00:00Z',
    'type', 'adjustment_decision', 'actor_profile_id', '3b210000-0000-4000-8000-000000000001',
    'payload', jsonb_build_object('request_id', '9b210000-0000-4000-8000-000000000001', 'accepted', false)
  ))) -> 'results' -> 0 ->> 'reason'),
  'adjustment_audience_mismatch',
  'an unintended kiosk cannot decide a known targeted request'
);

reset role;
select is((select status from public.adjustment_requests where id = '9b210000-0000-4000-8000-000000000001'), 'waiting', 'the unintended decision leaves the targeted request waiting');

select pg_temp.as_user('2b210000-0000-4000-8000-000000000001');
select is((select public.admin_void_sequence('5b210000-0000-4000-8000-000000000004', 1, 2, 'Release the unintended targeted decision') ->> 'ok'), 'true', 'the unintended targeted decision head can be voided');

reset role;
select pg_temp.as_user('2b210000-0000-4000-8000-000000000003');
select is(
  (select pg_temp.push_stock('8b210000-0000-4000-8000-000000000003', 1, 'stock_damage', 1, 'intended targeted apply', '9b210000-0000-4000-8000-000000000001') -> 'results' -> 0 ->> 'status'),
  'applied',
  'the intended kiosk can apply the targeted request'
);

reset role;
select is((select quantity from public.stock_balances where product_id = '6b210000-0000-4000-8000-000000000001'), 7::bigint, 'the intended apply changes quantity once');
select is((select applied_event_id from public.adjustment_requests where id = '9b210000-0000-4000-8000-000000000001'), '8b210000-0000-4000-8000-000000000003'::uuid, 'the intended apply binds the targeted request');
select is((select status from public.adjustment_requests where id = '9b210000-0000-4000-8000-000000000001'), 'accepted', 'the intended apply completes the targeted request');

select pg_temp.as_user('2b210000-0000-4000-8000-000000000004');
select is(
  (select pg_temp.push_stock('8b210000-0000-4000-8000-000000000004', 3, 'stock_receipt', 2, 'broadcast apply', (select request_id from b2_broadcast)) -> 'results' -> 0 ->> 'status'),
  'applied',
  'a broadcast adjustment can still be applied by an eligible kiosk'
);

reset role;
select is((select quantity from public.stock_balances where product_id = '6b210000-0000-4000-8000-000000000001'), 9::bigint, 'the broadcast apply changes quantity once');

select * from finish();
rollback;
