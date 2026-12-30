begin;

select no_plan();

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
) values
  ('00000000-0000-4000-8000-000000000000', '2d000000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'm41-admin@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2d000000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'm41-staff@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2d000000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'm41-kiosk@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2d000000-0000-4000-8000-000000000004', 'authenticated', 'authenticated', 'm41-kiosk-b@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2d000000-0000-4000-8000-000000000005', 'authenticated', 'authenticated', 'm41-pending@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2d000000-0000-4000-8000-000000000006', 'authenticated', 'authenticated', 'm41-disabled@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2d000000-0000-4000-8000-000000000007', 'authenticated', 'authenticated', 'm41-revoked@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2d000000-0000-4000-8000-000000000008', 'authenticated', 'authenticated', 'm41-admin-android@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2d000000-0000-4000-8000-000000000009', 'authenticated', 'authenticated', 'm41-staff-android@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2d000000-0000-4000-8000-00000000000a', 'authenticated', 'authenticated', 'm41-origin-off@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2d000000-0000-4000-8000-00000000000b', 'authenticated', 'authenticated', 'm41-unknown@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2d000000-0000-4000-8000-00000000000c', 'authenticated', 'authenticated', 'm41-origin-off-att@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '');

insert into public.profiles (id, auth_user_id, role, display_name) values
  ('3d000000-0000-4000-8000-000000000001', '2d000000-0000-4000-8000-000000000001', 'admin', 'M4.1 owner'),
  ('3d000000-0000-4000-8000-000000000002', '2d000000-0000-4000-8000-000000000002', 'staff', 'M4.1 cashier');
insert into public.employees (id, profile_id) values
  ('4d000000-0000-4000-8000-000000000001', '3d000000-0000-4000-8000-000000000001'),
  ('4d000000-0000-4000-8000-000000000002', '3d000000-0000-4000-8000-000000000002');

insert into public.kiosk_devices (id, auth_user_id, label, device_class, activation_state, origin_enabled) values
  ('5d000000-0000-4000-8000-000000000003', '2d000000-0000-4000-8000-000000000003', 'M4.1 kiosk', 'windows_kiosk', 'active', true),
  ('5d000000-0000-4000-8000-000000000004', '2d000000-0000-4000-8000-000000000004', 'M4.1 second kiosk', 'windows_kiosk', 'active', true),
  ('5d000000-0000-4000-8000-000000000006', '2d000000-0000-4000-8000-000000000006', 'M4.1 disabled kiosk', 'windows_kiosk', 'disabled', false),
  ('5d000000-0000-4000-8000-000000000007', '2d000000-0000-4000-8000-000000000007', 'M4.1 revoked kiosk', 'windows_kiosk', 'disabled', false),
  ('5d000000-0000-4000-8000-000000000008', '2d000000-0000-4000-8000-000000000008', 'M4.1 admin android', 'admin_android', 'active', false),
  ('5d000000-0000-4000-8000-000000000009', '2d000000-0000-4000-8000-000000000009', 'M4.1 staff android', 'staff_android', 'active', false),
  ('5d000000-0000-4000-8000-00000000000a', '2d000000-0000-4000-8000-00000000000a', 'M4.1 origin off', 'windows_kiosk', 'active', false),
  ('5d000000-0000-4000-8000-00000000000c', '2d000000-0000-4000-8000-00000000000c', 'M4.1 origin off attendance', 'windows_kiosk', 'active', false);

insert into public.kiosk_devices (id, auth_user_id, label) values
  ('5d000000-0000-4000-8000-000000000005', '2d000000-0000-4000-8000-000000000005', 'M4.1 default device');

update public.kiosk_devices set revoked_at = now() where id = '5d000000-0000-4000-8000-000000000007';

select set_config('app.stock_write', 'on', true);
insert into public.products (id, sku, status, name, source_label, base_unit, location_id, record_version)
values ('6d000000-0000-4000-8000-000000000001', 'SYL-00771', 'active', 'M4.1 crackers', 'M4.1 crackers', 'piece', '10000000-0000-4000-8000-000000000001', 1);
insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision)
values ('6d000000-0000-4000-8000-000000000001', 4, true, 1);
insert into public.stock_batches (id, product_id, quantity)
values ('7d000000-0000-4000-8000-000000000001', '6d000000-0000-4000-8000-000000000001', 4);
insert into public.product_costs (product_id, cost_centavos)
values ('6d000000-0000-4000-8000-000000000001', 250);
select set_config('app.stock_write', 'off', true);

select is(
  (select device_class || ':' || activation_state || ':' || origin_enabled::text
   from public.kiosk_devices where id = '5d000000-0000-4000-8000-000000000005'),
  'unclassified:pending:false',
  'a new device row defaults to unclassified, pending, and origin-disabled'
);

select throws_ok(
  $$insert into public.kiosk_devices (auth_user_id, label, device_class, activation_state, origin_enabled)
    values ('2d000000-0000-4000-8000-00000000000b', 'Unknown class', 'shop_tablet', 'active', false)$$,
  '23514',
  'new row for relation "kiosk_devices" violates check constraint "kiosk_devices_class_allowed"',
  'an unsupported device class is refused by constraint'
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

create function pg_temp.as_user(p_user uuid) returns void language plpgsql as $$
declare
  sid uuid;
begin
  sid := pg_temp.ensure_session(p_user);
  perform set_config('request.jwt.claim.sub', p_user::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated', 'session_id', sid)::text, true);
  execute 'set local role authenticated';
end $$;

select pg_temp.as_user('2d000000-0000-4000-8000-000000000003');
select is(
  (select public.sync_snapshot() ->> 'device_id'),
  '5d000000-0000-4000-8000-000000000003',
  'an authorized Windows kiosk still receives its snapshot'
);
select ok(
  (select public.sync_snapshot() -> 'costs') is not null,
  'the authorized kiosk snapshot still includes costs'
);
select is(
  (select public.sync_pull(0) ->> 'device_id'),
  '5d000000-0000-4000-8000-000000000003',
  'an authorized Windows kiosk can still pull commands'
);
select is(
  (select public.sync_push('[]'::jsonb) ->> 'ok'),
  'true',
  'an authorized Windows kiosk can still push an empty batch'
);
select is(
  (select public.sync_ack(array[]::uuid[]) ->> 'ok'),
  'true',
  'an authorized Windows kiosk can still acknowledge commands'
);
select is(
  (select public.sync_report(jsonb_build_object('generation', 1, 'last_applied_seq', 0, 'schema_version', 1, 'pending', '[]'::jsonb)) ->> 'status'),
  'healthy',
  'an authorized Windows kiosk still receives a healthy report'
);
select is(
  (select public.sync_fence() ->> 'generation'),
  '1',
  'an authorized Windows kiosk can still call the fence'
);
select ok(
  (select public.sync_issue_lease(1) ->> 'device_id') = '5d000000-0000-4000-8000-000000000003',
  'an authorized Windows kiosk can still issue a lease'
);
select throws_ok(
  $$select public.sync_import_review_state('6d000000-0000-4000-8000-000000000099')$$,
  'P0001',
  'missing_row',
  'an authorized Windows kiosk still reaches import-review state'
);
select is(
  (select schema_version from public.app_compatibility where id = 1),
  1,
  'an authorized Windows kiosk can still read compatibility through RLS'
);

select is(
  (select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '8d000000-0000-4000-8000-000000000001',
    'generation', 1, 'device_seq', 1, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-21T00:00:00Z',
    'type', 'stock_receipt', 'actor_profile_id', '3d000000-0000-4000-8000-000000000002',
    'payload', jsonb_build_object('product_id', '6d000000-0000-4000-8000-000000000001', 'quantity', 1, 'note', 'legacy missing device id')
  ))) -> 'results' -> 0 ->> 'status'),
  'applied',
  'a legitimate legacy event without device_id still applies'
);

select is(
  (select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '8d000000-0000-4000-8000-000000000002',
    'generation', 1, 'device_seq', 2, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-21T00:01:00Z',
    'type', 'stock_damage', 'actor_profile_id', '3d000000-0000-4000-8000-000000000002',
    'device_id', '5d000000-0000-4000-8000-000000000004',
    'payload', jsonb_build_object('product_id', '6d000000-0000-4000-8000-000000000001', 'quantity', 1, 'note', 'mismatch')
  ))) -> 'results' -> 0 ->> 'reason'),
  'device_mismatch',
  'a mismatched envelope device_id is refused'
);

reset role;
select pg_temp.as_user('2d000000-0000-4000-8000-000000000004');
select is(
  (select public.sync_snapshot() ->> 'device_id'),
  '5d000000-0000-4000-8000-000000000004',
  'a second authorized Windows kiosk remains independently usable'
);

reset role;
select pg_temp.as_user('2d000000-0000-4000-8000-000000000005');
select is(
  (select public.sync_snapshot() ->> 'error'),
  'device_unauthorized',
  'a pending default device cannot retrieve a privileged snapshot'
);
select ok(
  (select public.sync_snapshot() -> 'costs') is null,
  'a refused snapshot does not include costs'
);
select throws_ok(
  $$select public.sync_pull(0)$$,
  '42501',
  'device_unauthorized',
  'a pending default device cannot pull commands'
);
select throws_ok(
  $$select public.sync_push('[]'::jsonb)$$,
  '42501',
  'device_unauthorized',
  'a pending default device cannot push'
);
select throws_ok(
  $$select public.sync_ack(array[]::uuid[])$$,
  '42501',
  'device_unauthorized',
  'a pending default device cannot acknowledge'
);
select throws_ok(
  $$select public.sync_report('{"generation":1,"schema_version":1}'::jsonb)$$,
  '42501',
  'device_unauthorized',
  'a pending default device cannot report'
);
select throws_ok(
  $$select public.sync_issue_lease(1)$$,
  '42501',
  'device_unauthorized',
  'a pending default device cannot issue a lease'
);
select throws_ok(
  $$select public.sync_fence()$$,
  '42501',
  'device_unauthorized',
  'a pending default device cannot call the fence'
);
select throws_ok(
  $$select public.sync_import_review_state('6d000000-0000-4000-8000-000000000099')$$,
  '42501',
  'device_unauthorized',
  'a pending default device cannot read import-review state'
);
select is(
  (select count(*) from public.app_compatibility),
  0::bigint,
  'a pending default device cannot read compatibility through RLS'
);
select is(
  (select count(*) from public.products),
  0::bigint,
  'a pending default device cannot read products through RLS'
);

reset role;
select pg_temp.as_user('2d000000-0000-4000-8000-000000000006');
select is((select public.sync_snapshot() ->> 'error'), 'device_unauthorized', 'a disabled device cannot retrieve a snapshot');
select throws_ok($$select public.sync_pull(0)$$, '42501', 'device_unauthorized', 'a disabled device cannot pull');

reset role;
select pg_temp.as_user('2d000000-0000-4000-8000-000000000007');
select is((select public.sync_snapshot() ->> 'error'), 'device_unauthorized', 'a revoked device cannot retrieve a snapshot');
select throws_ok($$select public.sync_push('[]'::jsonb)$$, '42501', 'device_unauthorized', 'a revoked device cannot push');

reset role;
select pg_temp.as_user('2d000000-0000-4000-8000-000000000008');
select is((select public.sync_snapshot() ->> 'error'), 'device_unauthorized', 'admin_android cannot retrieve the administrator snapshot');
select ok((select public.sync_snapshot() -> 'costs') is null, 'admin_android snapshot refusal includes no costs');
select throws_ok($$select public.sync_pull(0)$$, '42501', 'device_unauthorized', 'admin_android cannot pull unrestricted commands');
select throws_ok($$select public.sync_push('[]'::jsonb)$$, '42501', 'device_unauthorized', 'admin_android cannot push');

reset role;
select pg_temp.as_user('2d000000-0000-4000-8000-000000000009');
select is((select public.sync_snapshot() ->> 'error'), 'device_unauthorized', 'staff_android cannot retrieve the administrator snapshot');
select throws_ok($$select public.sync_pull(0)$$, '42501', 'device_unauthorized', 'staff_android cannot pull unrestricted commands');
select throws_ok(
  $$select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '8d000000-0000-4000-8000-000000000010',
    'generation', 1, 'device_seq', 1, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-21T00:02:00Z',
    'type', 'attendance_clock_in', 'actor_profile_id', '3d000000-0000-4000-8000-000000000002',
    'device_id', '5d000000-0000-4000-8000-000000000009',
    'payload', jsonb_build_object('employee_id', '4d000000-0000-4000-8000-000000000002')
  )))$$,
  '42501',
  'device_unauthorized',
  'a non-kiosk identity cannot originate original attendance'
);

reset role;
select pg_temp.as_user('2d000000-0000-4000-8000-00000000000a');
select is(
  (select public.sync_snapshot() ->> 'device_id'),
  '5d000000-0000-4000-8000-00000000000a',
  'an active Windows kiosk with origin disabled can still read its snapshot'
);
select is(
  (select public.sync_pull(0) ->> 'device_id'),
  '5d000000-0000-4000-8000-00000000000a',
  'an active Windows kiosk with origin disabled can still pull commands'
);
select is(
  (select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '8d000000-0000-4000-8000-000000000011',
    'generation', 1, 'device_seq', 1, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-21T00:03:00Z',
    'type', 'stock_receipt', 'actor_profile_id', '3d000000-0000-4000-8000-000000000002',
    'device_id', '5d000000-0000-4000-8000-00000000000a',
    'payload', jsonb_build_object('product_id', '6d000000-0000-4000-8000-000000000001', 'quantity', 1, 'note', 'origin off')
  ))) -> 'results' -> 0 ->> 'reason'),
  'origin_disabled',
  'an active Windows kiosk with origin disabled cannot originate stock'
);
reset role;
select is(
  (select last_applied_seq from public.kiosk_devices where id = '5d000000-0000-4000-8000-00000000000a'),
  0::bigint,
  'an origin refusal does not advance the sequence'
);

reset role;
select pg_temp.as_user('2d000000-0000-4000-8000-00000000000c');
select is(
  (select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '8d000000-0000-4000-8000-000000000012',
    'generation', 1, 'device_seq', 1, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-21T00:04:00Z',
    'type', 'attendance_clock_in', 'actor_profile_id', '3d000000-0000-4000-8000-000000000002',
    'device_id', '5d000000-0000-4000-8000-00000000000c',
    'payload', jsonb_build_object('employee_id', '4d000000-0000-4000-8000-000000000002')
  ))) -> 'results' -> 0 ->> 'reason'),
  'origin_disabled',
  'an active Windows kiosk with origin disabled cannot originate attendance'
);
reset role;
select is(
  (select quantity from public.stock_balances where product_id = '6d000000-0000-4000-8000-000000000001'),
  5::bigint,
  'authorized legacy receipt changed quantity once and refused origins did not'
);
select is(
  (select count(*) from public.attendance_shifts where employee_id = '4d000000-0000-4000-8000-000000000002'),
  0::bigint,
  'an origin-disabled attendance refusal created no shift'
);

reset role;
select pg_temp.as_user('2d000000-0000-4000-8000-000000000004');
select is(
  (select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '8d000000-0000-4000-8000-000000000013',
    'generation', 1, 'device_seq', 1, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-21T00:05:00Z',
    'type', 'price_change', 'actor_profile_id', '3d000000-0000-4000-8000-000000000002',
    'device_id', '5d000000-0000-4000-8000-000000000004',
    'base_version', 1,
    'payload', jsonb_build_object('product_id', '6d000000-0000-4000-8000-000000000001', 'centavos', 100, 'confirm_zero', false)
  ))) -> 'results' -> 0 ->> 'reason'),
  'forbidden_event',
  'staff actors still cannot push a price change'
);

reset role;
select pg_temp.as_user('2d000000-0000-4000-8000-000000000001');
select throws_ok(
  $$select public.sync_push('[]'::jsonb)$$,
  '42501',
  'device_unauthorized',
  'a hosted administrator cannot gain device-origin rights'
);
select is(
  (select public.admin_change_price('6d000000-0000-4000-8000-000000000001', 175, false, 1) ->> 'ok'),
  'true',
  'hosted administrator price access remains available'
);

reset role;
select pg_temp.as_user('2d000000-0000-4000-8000-000000000003');
select throws_ok(
  $$update public.kiosk_devices set device_class = 'admin_android' where id = '5d000000-0000-4000-8000-000000000003'$$,
  '42501',
  'permission denied for table kiosk_devices',
  'a device principal cannot change its own class'
);
select throws_ok(
  $$update public.kiosk_devices set activation_state = 'disabled' where id = '5d000000-0000-4000-8000-000000000003'$$,
  '42501',
  'permission denied for table kiosk_devices',
  'a device principal cannot change its own activation'
);
select throws_ok(
  $$update public.kiosk_devices set origin_enabled = false where id = '5d000000-0000-4000-8000-000000000003'$$,
  '42501',
  'permission denied for table kiosk_devices',
  'a device principal cannot change its own origin privilege'
);

reset role;
-- Temporary grants and policies exist only inside this rolled-back test so the
-- trigger can be observed independently of the permanent table-permission denial.
grant insert, update on public.kiosk_devices to authenticated;
grant select, insert, update on public.kiosk_devices to anon;
create policy m41_trigger_auth_select on public.kiosk_devices for select to authenticated using (true);
create policy m41_trigger_auth_insert on public.kiosk_devices for insert to authenticated with check (true);
create policy m41_trigger_auth_update on public.kiosk_devices for update to authenticated using (true) with check (true);
create policy m41_trigger_anon_select on public.kiosk_devices for select to anon using (true);
create policy m41_trigger_anon_update on public.kiosk_devices for update to anon using (true) with check (true);
select pg_temp.as_user('2d000000-0000-4000-8000-000000000003');
select throws_ok(
  $$update public.kiosk_devices set device_class = 'admin_android' where id = '5d000000-0000-4000-8000-000000000003'$$,
  '42501',
  'device_privilege_locked',
  'the privilege trigger refuses an authenticated class change'
);
select throws_ok(
  $$update public.kiosk_devices set activation_state = 'disabled' where id = '5d000000-0000-4000-8000-000000000003'$$,
  '42501',
  'device_privilege_locked',
  'the privilege trigger refuses an authenticated activation change'
);
select throws_ok(
  $$update public.kiosk_devices set origin_enabled = false where id = '5d000000-0000-4000-8000-000000000003'$$,
  '42501',
  'device_privilege_locked',
  'the privilege trigger refuses an authenticated origin change'
);
select throws_ok(
  $$update public.kiosk_devices set auth_user_id = '2d000000-0000-4000-8000-000000000004' where id = '5d000000-0000-4000-8000-000000000003'$$,
  '42501',
  'device_privilege_locked',
  'the privilege trigger refuses an authenticated authentication-binding change'
);
select throws_ok(
  $$update public.kiosk_devices set revoked_at = now() where id = '5d000000-0000-4000-8000-000000000003'$$,
  '42501',
  'device_privilege_locked',
  'the privilege trigger refuses an authenticated revocation change'
);
select throws_ok(
  $$insert into public.kiosk_devices (auth_user_id, label) values ('2d000000-0000-4000-8000-00000000000b', 'Forged device')$$,
  '42501',
  'device_privilege_locked',
  'the privilege trigger refuses an authenticated device insert'
);

reset role;
set local role anon;
select throws_ok(
  $$update public.kiosk_devices set origin_enabled = true where id = '5d000000-0000-4000-8000-000000000005'$$,
  '42501',
  'device_privilege_locked',
  'the privilege trigger refuses an anonymous origin change'
);
reset role;
drop policy m41_trigger_auth_select on public.kiosk_devices;
drop policy m41_trigger_auth_insert on public.kiosk_devices;
drop policy m41_trigger_auth_update on public.kiosk_devices;
drop policy m41_trigger_anon_select on public.kiosk_devices;
drop policy m41_trigger_anon_update on public.kiosk_devices;
revoke insert, update on public.kiosk_devices from authenticated;
revoke select, insert, update on public.kiosk_devices from anon;
select pg_temp.as_user('2d000000-0000-4000-8000-000000000003');
select throws_ok(
  $$update public.kiosk_devices set device_class = 'windows_kiosk' where id = '5d000000-0000-4000-8000-000000000003'$$,
  '42501',
  'permission denied for table kiosk_devices',
  'permanent table grants still refuse a device class change after the trigger probe'
);

select pg_temp.as_user('2d000000-0000-4000-8000-000000000001');
select is(
  (select public.admin_revoke_device('5d000000-0000-4000-8000-000000000004') ->> 'ok'),
  'true',
  'authorized administrator revocation still succeeds'
);
reset role;
select is(
  (select activation_state || ':' || origin_enabled::text || ':' || (revoked_at is not null)::text
   from public.kiosk_devices where id = '5d000000-0000-4000-8000-000000000004'),
  'disabled:false:true',
  'administrator revocation sets revoked, disabled, and origin-disabled together'
);
select is(
  (select count(*) from public.sync_commands
   where command_type = 'device_revoked'
     and payload ->> 'device_id' = '5d000000-0000-4000-8000-000000000004'),
  1::bigint,
  'administrator revocation still enqueues one device_revoked command'
);
select pg_temp.as_user('2d000000-0000-4000-8000-000000000004');
select is(
  (select public.sync_snapshot() ->> 'error'),
  'device_unauthorized',
  'a kiosk revoked through the administrator RPC cannot retrieve a snapshot'
);

reset role;
select is(
  (select count(*) from public.applied_events where device_id = '5d000000-0000-4000-8000-000000000005'),
  0::bigint,
  'refused pending-device actions created no applied events'
);
select is(
  (select schema_version from public.app_compatibility where id = 1),
  1,
  'schema_version remains 1'
);

select * from finish();
rollback;
