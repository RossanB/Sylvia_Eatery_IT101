begin;

select no_plan();

select is(
  (select max_payload_version from public.app_compatibility where id = 1),
  2,
  'payload version 2 is accepted'
);

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
) values (
  '00000000-0000-4000-8000-000000000000', '24000000-0000-4000-8000-000000000004', 'authenticated', 'authenticated',
  'phase3-device@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''
), (
  '00000000-0000-4000-8000-000000000000', '24000000-0000-4000-8000-000000000002', 'authenticated', 'authenticated',
  'phase3-staff@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''
);

insert into public.profiles (id, auth_user_id, role, display_name) values
  ('34000000-0000-4000-8000-000000000002', '24000000-0000-4000-8000-000000000002', 'staff', 'Phase 3 cashier');
insert into public.employees (id, profile_id) values
  ('44000000-0000-4000-8000-000000000002', '34000000-0000-4000-8000-000000000002');
insert into public.kiosk_devices (id, auth_user_id, label, device_class, activation_state, origin_enabled) values
  ('54000000-0000-4000-8000-000000000001', '24000000-0000-4000-8000-000000000004', 'Phase 3 kiosk', 'windows_kiosk', 'active', true);

select set_config('app.stock_write', 'on', true);
insert into public.products (id, sku, status, name, source_label, base_unit, location_id, record_version)
values ('64000000-0000-4000-8000-000000000020', 'SYL-00820', 'active', 'Origin biscuit', 'Origin biscuit', 'piece', '10000000-0000-4000-8000-000000000001', 1);
insert into public.stock_balances (product_id, quantity, has_baseline)
values ('64000000-0000-4000-8000-000000000020', null, false);
select set_config('app.stock_write', 'off', true);

insert into public.sku_leases (device_id, generation, range_start, range_end)
values ('54000000-0000-4000-8000-000000000001', 1, 51, 53);
select setval('public.sku_seq', 50, true);
select is(app_private.next_sku(), 'SYL-00054', 'next_sku skips a leased range');

select throws_ok(
  $$insert into public.sku_leases (device_id, generation, range_start, range_end)
    values ('54000000-0000-4000-8000-000000000001', 1, 53, 55)$$,
  'P0001',
  'lease_overlap',
  'leased ranges cannot overlap'
);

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

create function pg_temp.use_sub(p_sub text) returns void language plpgsql as $$
declare
  sid uuid;
begin
  sid := pg_temp.ensure_session(p_sub::uuid);
  perform set_config('request.jwt.claim.sub', p_sub, true);
  perform set_config('request.jwt.claims', json_build_object('sub', p_sub, 'role', 'authenticated', 'session_id', sid)::text, true);
end;
$$;

create function pg_temp.ev(p_id uuid, p_seq bigint, p_version integer, p_type text, p_payload jsonb)
returns jsonb language sql as $$
  select jsonb_build_object(
    'event_id', p_id, 'generation', 1, 'device_seq', p_seq, 'payload_version', p_version, 'schema_version', 1,
    'created_at', '2026-12-17T00:00:00Z', 'type', p_type,
    'actor_profile_id', '34000000-0000-4000-8000-000000000002',
    'device_id', '54000000-0000-4000-8000-000000000001',
    'base_version', null, 'payload', p_payload
  );
$$;

create function pg_temp.movement_id(p_id uuid)
returns text language sql security definer set search_path = '' as $$
  select id::text from public.stock_movements where id = p_id;
$$;

select pg_temp.use_sub('24000000-0000-4000-8000-000000000004');
set local role authenticated;

select is(
  (public.sync_push(jsonb_build_array(pg_temp.ev(
    '84000000-0000-4000-8000-000000000001', 1, 1, 'stock_receipt',
    jsonb_build_object('product_id', '64000000-0000-4000-8000-000000000020', 'quantity', 2, 'note', 'version one')
  )))->'results'->0->>'status'),
  'applied',
  'payload version 1 may omit origin ids'
);

select is(
  (public.sync_push(jsonb_build_array(pg_temp.ev(
    '84000000-0000-4000-8000-000000000002', 2, 2, 'stock_receipt',
    jsonb_build_object('product_id', '64000000-0000-4000-8000-000000000020', 'quantity', 2, 'note', 'missing id')
  )))->'results'->0->>'reason'),
  'missing_origin_id',
  'payload version 2 requires an origin id'
);

select is(
  (select quantity from public.stock_balances where product_id = '64000000-0000-4000-8000-000000000020'),
  null,
  'a rejected origin id leaves stock unchanged'
);

select is(
  (public.sync_push(jsonb_build_array(pg_temp.ev(
    '84000000-0000-4000-8000-000000000002', 2, 2, 'stock_receipt',
    jsonb_build_object(
      'product_id', '64000000-0000-4000-8000-000000000020', 'quantity', 3, 'note', 'named',
      'line_id', '84000000-0000-4000-8000-000000000013'
    )
  )))->'results'->0->>'status'),
  'applied',
  'a supplied origin id is stored'
);

select is(
  pg_temp.movement_id('84000000-0000-4000-8000-000000000013'),
  '84000000-0000-4000-8000-000000000013',
  'the receipt movement keeps the kiosk id'
);

select is(
  (public.sync_push(jsonb_build_array(pg_temp.ev(
    '84000000-0000-4000-8000-000000000004', 3, 2, 'stock_receipt',
    jsonb_build_object('product_id', '64000000-0000-4000-8000-000000000020', 'quantity', 1, 'line_id', 'not-a-uuid')
  )))->'results'->0->>'reason'),
  'invalid_origin_id',
  'an invalid origin id is rejected'
);

select is(
  (public.sync_push(jsonb_build_array(pg_temp.ev(
    '84000000-0000-4000-8000-000000000004', 3, 2, 'stock_receipt',
    jsonb_build_object(
      'product_id', '64000000-0000-4000-8000-000000000020', 'quantity', 1,
      'line_id', '64000000-0000-4000-8000-000000000020'
    )
  )))->'results'->0->>'reason'),
  'origin_collision',
  'an origin id that already belongs to another record is rejected'
);

select * from finish();
rollback;
