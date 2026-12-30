begin;

select no_plan();

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
) values
  ('00000000-0000-4000-8000-000000000000', '21000000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'sync-staff@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '21000000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'sync-admin@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '21000000-0000-4000-8000-000000000004', 'authenticated', 'authenticated', 'sync-device@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '');

insert into public.profiles (id, auth_user_id, role, display_name) values
  ('31000000-0000-4000-8000-000000000002', '21000000-0000-4000-8000-000000000002', 'staff', 'Sync cashier'),
  ('31000000-0000-4000-8000-000000000003', '21000000-0000-4000-8000-000000000003', 'admin', 'Sync owner');
insert into public.employees (id, profile_id) values
  ('41000000-0000-4000-8000-000000000002', '31000000-0000-4000-8000-000000000002'),
  ('41000000-0000-4000-8000-000000000003', '31000000-0000-4000-8000-000000000003');
insert into public.kiosk_devices (id, auth_user_id, label, device_class, activation_state, origin_enabled) values
  ('51000000-0000-4000-8000-000000000001', '21000000-0000-4000-8000-000000000004', 'Sync kiosk', 'windows_kiosk', 'active', true);

select set_config('app.stock_write', 'on', true);
insert into public.products (id, sku, status, name, source_label, base_unit, location_id, record_version)
values ('61000000-0000-4000-8000-000000000001', 'SYL-00996', 'active', 'Sync crackers', 'Sync crackers', 'piece', '10000000-0000-4000-8000-000000000001', 1);
insert into public.stock_balances (product_id, quantity, has_baseline) values ('61000000-0000-4000-8000-000000000001', null, false);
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

select set_config('request.jwt.claim.sub', '21000000-0000-4000-8000-000000000004', true);
select set_config('request.jwt.claims', json_build_object('sub', '21000000-0000-4000-8000-000000000004', 'role', 'authenticated', 'session_id', pg_temp.ensure_session('21000000-0000-4000-8000-000000000004'))::text, true);
set local role authenticated;

select is(
  (select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '81000000-0000-4000-8000-000000000001',
    'generation', 1, 'device_seq', 1, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-16T00:00:00Z',
    'type', 'stock_receipt', 'actor_profile_id', '31000000-0000-4000-8000-000000000002',
    'device_id', '51000000-0000-4000-8000-000000000001',
    'payload', jsonb_build_object('product_id', '61000000-0000-4000-8000-000000000001', 'quantity', 10, 'note', 'before count')
  ))) -> 'results' -> 0 ->> 'status'),
  'applied',
  'pre-count receipt applies'
);

select is(
  (select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '81000000-0000-4000-8000-000000000002',
    'generation', 1, 'device_seq', 2, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-16T00:00:00Z',
    'type', 'stock_opening', 'actor_profile_id', '31000000-0000-4000-8000-000000000002',
    'device_id', '51000000-0000-4000-8000-000000000001',
    'payload', jsonb_build_object('product_id', '61000000-0000-4000-8000-000000000001', 'counted', 4, 'confirm_zero', false)
  ))) -> 'results' -> 0 ->> 'status'),
  'applied',
  'opening count applies'
);

reset role;
select is((select quantity from public.stock_movements where event_id = '81000000-0000-4000-8000-000000000001'), 10::bigint, 'pre-count receipt stays in history');
select is((select quantity from public.stock_balances where product_id = '61000000-0000-4000-8000-000000000001'), 4::bigint, 'opening count is not added to the receipt');
set local role authenticated;

select is(
  (select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '81000000-0000-4000-8000-000000000001',
    'generation', 1, 'device_seq', 1, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-16T00:00:00Z',
    'type', 'stock_receipt', 'actor_profile_id', '31000000-0000-4000-8000-000000000002',
    'device_id', '51000000-0000-4000-8000-000000000001',
    'payload', jsonb_build_object('product_id', '61000000-0000-4000-8000-000000000001', 'quantity', 10, 'note', 'before count')
  ))) -> 'results' -> 0 ->> 'status'),
  'duplicate',
  'the same payload is acknowledged again'
);

select throws_ok(
  $$select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '81000000-0000-4000-8000-000000000001',
    'generation', 1, 'device_seq', 3, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-16T00:00:00Z',
    'type', 'stock_receipt', 'actor_profile_id', '31000000-0000-4000-8000-000000000002',
    'device_id', '51000000-0000-4000-8000-000000000001',
    'payload', jsonb_build_object('product_id', '61000000-0000-4000-8000-000000000001', 'quantity', 99, 'note', 'different')
  )))$$,
  'P0001',
  'payload_conflict',
  'a different payload for an applied event conflicts'
);

select is(
  (select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '81000000-0000-4000-8000-000000000003',
    'generation', 1, 'device_seq', 3, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-16T00:00:00Z',
    'type', 'price_change', 'actor_profile_id', '31000000-0000-4000-8000-000000000002',
    'base_version', 1, 'device_id', '51000000-0000-4000-8000-000000000001',
    'payload', jsonb_build_object('product_id', '61000000-0000-4000-8000-000000000001', 'centavos', 500, 'confirm_zero', false)
  ))) -> 'results' -> 0 ->> 'status'),
  'rejected',
  'a staff actor cannot push a price change'
);
reset role;
select is((select last_applied_seq from public.kiosk_devices where id = '51000000-0000-4000-8000-000000000001'), 2::bigint, 'a rejected head does not advance the sequence');
set local role authenticated;

select is(
  (select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '81000000-0000-4000-8000-000000000003',
    'generation', 1, 'device_seq', 3, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-16T00:00:00Z',
    'type', 'stock_receipt', 'actor_profile_id', '31000000-0000-4000-8000-000000000002',
    'device_id', '51000000-0000-4000-8000-000000000001',
    'payload', jsonb_build_object('product_id', '61000000-0000-4000-8000-000000000001', 'quantity', 1, 'note', 'corrected')
  ))) -> 'results' -> 0 ->> 'status'),
  'applied',
  'a corrected head uses the original event id and sequence'
);

select throws_ok(
  $$select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '81000000-0000-4000-8000-000000000099',
    'generation', 1, 'device_seq', 9, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-16T00:00:00Z',
    'type', 'stock_receipt', 'actor_profile_id', '31000000-0000-4000-8000-000000000002',
    'device_id', '51000000-0000-4000-8000-000000000001',
    'payload', jsonb_build_object('product_id', '61000000-0000-4000-8000-000000000001', 'quantity', 1, 'note', 'gap')
  )))$$,
  'P0001',
  'missing_sequence',
  'a sequence gap applies nothing'
);

select * from finish();
rollback;
