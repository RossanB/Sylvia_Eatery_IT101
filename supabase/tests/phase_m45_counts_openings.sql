begin;

select no_plan();

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
) values
  ('00000000-0000-4000-8000-000000000000', '2b000000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'm45-admin@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2b000000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'm45-staff@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2b000000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'm45-kiosk-a@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2b000000-0000-4000-8000-000000000004', 'authenticated', 'authenticated', 'm45-kiosk-b@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '');

insert into public.profiles (id, auth_user_id, role, display_name) values
  ('3b000000-0000-4000-8000-000000000001', '2b000000-0000-4000-8000-000000000001', 'admin', 'M4.5 owner'),
  ('3b000000-0000-4000-8000-000000000002', '2b000000-0000-4000-8000-000000000002', 'staff', 'M4.5 cashier');
insert into public.employees (id, profile_id) values
  ('4b000000-0000-4000-8000-000000000001', '3b000000-0000-4000-8000-000000000001'),
  ('4b000000-0000-4000-8000-000000000002', '3b000000-0000-4000-8000-000000000002');
insert into public.kiosk_devices (id, auth_user_id, label, device_class, activation_state, origin_enabled) values
  ('5b000000-0000-4000-8000-000000000003', '2b000000-0000-4000-8000-000000000003', 'M4.5 kiosk A', 'windows_kiosk', 'active', true),
  ('5b000000-0000-4000-8000-000000000004', '2b000000-0000-4000-8000-000000000004', 'M4.5 kiosk B', 'windows_kiosk', 'active', true);

select set_config('app.stock_write', 'on', true);
insert into public.products (id, sku, status, name, source_label, base_unit, location_id, record_version)
values
  ('6b000000-0000-4000-8000-000000000001', 'SYL-00785', 'active', 'M4.5 counted crackers', 'M4.5 counted crackers', 'piece', '10000000-0000-4000-8000-000000000001', 1),
  ('6b000000-0000-4000-8000-000000000002', 'SYL-00786', 'active', 'M4.5 opening crackers', 'M4.5 opening crackers', 'piece', '10000000-0000-4000-8000-000000000001', 1);
insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision) values
  ('6b000000-0000-4000-8000-000000000001', 8, true, 4),
  ('6b000000-0000-4000-8000-000000000002', null, false, 0);
insert into public.stock_batches (id, product_id, quantity)
values ('7b000000-0000-4000-8000-000000000001', '6b000000-0000-4000-8000-000000000001', 8);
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

select pg_temp.as_user('2b000000-0000-4000-8000-000000000003');
select is(
  (select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '8b000000-0000-4000-8000-000000000001',
    'generation', 1, 'device_seq', 1, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-21T00:00:00Z',
    'type', 'stock_count_adjustment', 'actor_profile_id', '3b000000-0000-4000-8000-000000000002',
    'payload', jsonb_build_object(
      'product_id', '6b000000-0000-4000-8000-000000000001',
      'counted', 6,
      'inventory_revision', 3,
      'batch_id', '7b000000-0000-4000-8000-000000000001'
    )
  ))) -> 'results' -> 0 ->> 'reason'),
  'stale_revision',
  'a stale count from kiosk A is refused'
);

reset role;
select pg_temp.as_user('2b000000-0000-4000-8000-000000000004');
select is(
  (select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '8b000000-0000-4000-8000-000000000002',
    'generation', 1, 'device_seq', 1, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-21T00:00:00Z',
    'type', 'stock_count_adjustment', 'actor_profile_id', '3b000000-0000-4000-8000-000000000002',
    'payload', jsonb_build_object(
      'product_id', '6b000000-0000-4000-8000-000000000001',
      'counted', 5,
      'inventory_revision', 2,
      'batch_id', '7b000000-0000-4000-8000-000000000001'
    )
  ))) -> 'results' -> 0 ->> 'reason'),
  'stale_revision',
  'a second stale count from kiosk B is refused'
);

reset role;
select is((select quantity from public.stock_balances where product_id = '6b000000-0000-4000-8000-000000000001'), 8::bigint, 'two stale counts do not overwrite the newer balance');
select is((select inventory_revision from public.stock_balances where product_id = '6b000000-0000-4000-8000-000000000001'), 4::bigint, 'stale counts leave the current revision unchanged');
select is((select count(*)::integer from public.stock_conflicts where product_id = '6b000000-0000-4000-8000-000000000001' and reason = 'stale_revision' and status = 'open'), 2, 'both stale counts are retained as conflict evidence');

select pg_temp.as_user('2b000000-0000-4000-8000-000000000001');
select is(
  (select public.admin_void_sequence('5b000000-0000-4000-8000-000000000003', 1, 1, 'Stale count will be recounted') ->> 'ok'),
  'true',
  'the stale count head can be voided without rewriting the balance'
);
select is(
  (select public.admin_void_sequence('5b000000-0000-4000-8000-000000000004', 1, 1, 'Stale count will be recounted') ->> 'ok'),
  'true',
  'the second stale count head can be voided without rewriting the balance'
);

reset role;
select pg_temp.as_user('2b000000-0000-4000-8000-000000000003');
select is(
  (select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '8b000000-0000-4000-8000-000000000011',
    'generation', 1, 'device_seq', 2, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-21T00:00:00Z',
    'type', 'stock_opening', 'actor_profile_id', '3b000000-0000-4000-8000-000000000002',
    'payload', jsonb_build_object('product_id', '6b000000-0000-4000-8000-000000000002', 'counted', 7, 'confirm_zero', false)
  ))) -> 'results' -> 0 ->> 'status'),
  'applied',
  'the first valid opening applies'
);

reset role;
select pg_temp.as_user('2b000000-0000-4000-8000-000000000004');
select is(
  (select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '8b000000-0000-4000-8000-000000000012',
    'generation', 1, 'device_seq', 2, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-21T00:00:00Z',
    'type', 'stock_opening', 'actor_profile_id', '3b000000-0000-4000-8000-000000000002',
    'payload', jsonb_build_object('product_id', '6b000000-0000-4000-8000-000000000002', 'counted', 9, 'confirm_zero', false)
  ))) -> 'results' -> 0 ->> 'reason'),
  'second_opening',
  'the second opening is refused'
);

reset role;
select is((select quantity from public.stock_balances where product_id = '6b000000-0000-4000-8000-000000000002'), 7::bigint, 'the first opening quantity is preserved');
select is((select inventory_revision from public.stock_balances where product_id = '6b000000-0000-4000-8000-000000000002'), 1::bigint, 'the first opening advances the inventory revision');
select is((select count(*)::integer from public.stock_conflicts where event_id = '8b000000-0000-4000-8000-000000000012' and reason = 'second_opening' and status = 'open'), 1, 'the second opening is retained as conflict evidence');

create temporary table m45_opening as
select
  balances.inventory_revision,
  batches.id as batch_id
from public.stock_balances balances
join public.stock_batches batches on batches.product_id = balances.product_id
where balances.product_id = '6b000000-0000-4000-8000-000000000002';
grant select on table m45_opening to authenticated;

select pg_temp.as_user('2b000000-0000-4000-8000-000000000001');
select is(
  (select public.admin_void_sequence('5b000000-0000-4000-8000-000000000004', 1, 2, 'Recount the opening') ->> 'ok'),
  'true',
  'the second opening head can be voided before a later count'
);

reset role;
select pg_temp.as_user('2b000000-0000-4000-8000-000000000004');
select is(
  (select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '8b000000-0000-4000-8000-000000000013',
    'generation', 1, 'device_seq', 3, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-21T00:00:00Z',
    'type', 'stock_count_adjustment', 'actor_profile_id', '3b000000-0000-4000-8000-000000000001',
    'payload', jsonb_build_object(
      'product_id', '6b000000-0000-4000-8000-000000000002',
      'counted', 4,
      'inventory_revision', (select inventory_revision from m45_opening),
      'batch_id', (select batch_id from m45_opening),
      'decision', 'approved'
    )
  ))) -> 'results' -> 0 ->> 'status'),
  'applied',
  'a later current-revision count can correct a wrong first opening'
);

reset role;
select is((select quantity from public.stock_balances where product_id = '6b000000-0000-4000-8000-000000000002'), 4::bigint, 'the later count replaces the opening only at the current revision');
select is((select inventory_revision from public.stock_balances where product_id = '6b000000-0000-4000-8000-000000000002'), 2::bigint, 'the later count advances the inventory revision');

select pg_temp.as_user('2b000000-0000-4000-8000-000000000003');
select is(
  (select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '8b000000-0000-4000-8000-000000000014',
    'generation', 1, 'device_seq', 3, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-21T00:00:00Z',
    'type', 'stock_count_adjustment', 'actor_profile_id', '3b000000-0000-4000-8000-000000000001',
    'payload', jsonb_build_object(
      'product_id', '6b000000-0000-4000-8000-000000000002',
      'counted', 7,
      'inventory_revision', 1,
      'batch_id', (select batch_id from m45_opening),
      'decision', 'approved'
    )
  ))) -> 'results' -> 0 ->> 'reason'),
  'stale_revision',
  'an older count cannot overwrite the newer balance'
);

reset role;
select is((select quantity from public.stock_balances where product_id = '6b000000-0000-4000-8000-000000000002'), 4::bigint, 'the newer counted balance stays in place');

select * from finish();
rollback;
