begin;

select no_plan();

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
) values
  ('00000000-0000-4000-8000-000000000000', '2f000000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'item5d-admin@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2f000000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'item5d-staff@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2f000000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'item5d-staff-b@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2f000000-0000-4000-8000-000000000011', 'authenticated', 'authenticated', 'item5d-admin-phone@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2f000000-0000-4000-8000-000000000012', 'authenticated', 'authenticated', 'item5d-staff-phone@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2f000000-0000-4000-8000-000000000013', 'authenticated', 'authenticated', 'item5d-staff-b-phone@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2f000000-0000-4000-8000-000000000014', 'authenticated', 'authenticated', 'item5d-pending@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2f000000-0000-4000-8000-000000000015', 'authenticated', 'authenticated', 'item5d-disabled@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2f000000-0000-4000-8000-000000000016', 'authenticated', 'authenticated', 'item5d-revoked@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2f000000-0000-4000-8000-000000000017', 'authenticated', 'authenticated', 'item5d-unbound@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2f000000-0000-4000-8000-000000000018', 'authenticated', 'authenticated', 'item5d-kiosk@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '');

insert into public.profiles (id, auth_user_id, role, display_name) values
  ('3f000000-0000-4000-8000-000000000001', '2f000000-0000-4000-8000-000000000001', 'admin', 'Item 5 dataset owner'),
  ('3f000000-0000-4000-8000-000000000002', '2f000000-0000-4000-8000-000000000002', 'staff', 'Item 5 dataset cashier'),
  ('3f000000-0000-4000-8000-000000000003', '2f000000-0000-4000-8000-000000000003', 'staff', 'Item 5 other cashier');
insert into public.employees (id, profile_id) values
  ('4f000000-0000-4000-8000-000000000001', '3f000000-0000-4000-8000-000000000001'),
  ('4f000000-0000-4000-8000-000000000002', '3f000000-0000-4000-8000-000000000002'),
  ('4f000000-0000-4000-8000-000000000003', '3f000000-0000-4000-8000-000000000003');

insert into public.kiosk_devices (id, auth_user_id, label, device_class, activation_state, origin_enabled, bound_profile_id, bound_credential_epoch) values
  ('5f000000-0000-4000-8000-000000000011', '2f000000-0000-4000-8000-000000000011', 'Admin phone', 'admin_android', 'active', false, '3f000000-0000-4000-8000-000000000001', 1),
  ('5f000000-0000-4000-8000-000000000012', '2f000000-0000-4000-8000-000000000012', 'Staff phone', 'staff_android', 'active', false, '3f000000-0000-4000-8000-000000000002', 1),
  ('5f000000-0000-4000-8000-000000000013', '2f000000-0000-4000-8000-000000000013', 'Other staff phone', 'staff_android', 'active', false, '3f000000-0000-4000-8000-000000000003', 1),
  ('5f000000-0000-4000-8000-000000000015', '2f000000-0000-4000-8000-000000000015', 'Disabled staff phone', 'staff_android', 'disabled', false, '3f000000-0000-4000-8000-000000000002', 1),
  ('5f000000-0000-4000-8000-000000000016', '2f000000-0000-4000-8000-000000000016', 'Revoked staff phone', 'staff_android', 'disabled', false, '3f000000-0000-4000-8000-000000000002', 1),
  ('5f000000-0000-4000-8000-000000000017', '2f000000-0000-4000-8000-000000000017', 'Unbound android', 'staff_android', 'active', false, null, null),
  ('5f000000-0000-4000-8000-000000000018', '2f000000-0000-4000-8000-000000000018', 'Dataset kiosk', 'windows_kiosk', 'active', true, null, null);
insert into public.kiosk_devices (id, auth_user_id, label)
values ('5f000000-0000-4000-8000-000000000014', '2f000000-0000-4000-8000-000000000014', 'Pending phone');
update public.kiosk_devices set revoked_at = now() where id = '5f000000-0000-4000-8000-000000000016';

select set_config('app.stock_write', 'on', true);
insert into public.products (id, sku, status, name, source_label, base_unit, location_id, selling_price_centavos, record_version) values
  ('6f000000-0000-4000-8000-000000000001', 'SYL-00881', 'active', 'Dataset crackers', 'Dataset crackers', 'piece', '10000000-0000-4000-8000-000000000001', 1500, 1),
  ('6f000000-0000-4000-8000-000000000002', null, 'draft', 'Dataset draft tea', 'Dataset draft tea', 'piece', '10000000-0000-4000-8000-000000000001', null, 1);
insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision)
values ('6f000000-0000-4000-8000-000000000001', 6, true, 1);
insert into public.product_costs (product_id, cost_centavos)
values ('6f000000-0000-4000-8000-000000000001', 400);
insert into public.stock_movements (id, product_id, event_id, movement_type, quantity, direction, note, affects_balance)
values ('7f000000-0000-4000-8000-000000000001', '6f000000-0000-4000-8000-000000000001', '7f000000-0000-4000-8000-000000000099', 'stock_receipt', 6, 'in', 'secret movement', true);
select set_config('app.stock_write', 'off', true);

insert into public.attendance_shifts (id, employee_id, clock_in_at, clock_out_at) values
  ('8f000000-0000-4000-8000-000000000002', '4f000000-0000-4000-8000-000000000002', '2026-12-21T00:00:00Z', '2026-12-21T08:00:00Z'),
  ('8f000000-0000-4000-8000-000000000003', '4f000000-0000-4000-8000-000000000003', '2026-12-21T01:00:00Z', '2026-12-21T09:00:00Z');
insert into public.count_submissions (id, product_id, counted, inventory_revision, status, submitter_profile_id) values
  ('9f000000-0000-4000-8000-000000000002', '6f000000-0000-4000-8000-000000000001', 6, 1, 'approved', '3f000000-0000-4000-8000-000000000002'),
  ('9f000000-0000-4000-8000-000000000003', '6f000000-0000-4000-8000-000000000001', 5, 1, 'pending', '3f000000-0000-4000-8000-000000000003');
insert into public.import_jobs (id, source_name, status)
values ('af000000-0000-4000-8000-000000000001', 'private-import.csv', 'staged');
insert into public.sync_commands (id, cursor, command_type, payload, base_version, payload_version) values
  ('bf000000-0000-4000-8000-000000000001', 9001, 'cost_change', '{"product_id":"6f000000-0000-4000-8000-000000000001","cost_centavos":400}', 1, 1),
  ('bf000000-0000-4000-8000-000000000002', 9002, 'employee_upsert', '{"profile_id":"3f000000-0000-4000-8000-000000000002","display_name":"Item 5 dataset cashier"}', 1, 1),
  ('bf000000-0000-4000-8000-000000000003', 9003, 'employee_upsert', '{"profile_id":"3f000000-0000-4000-8000-000000000003","display_name":"Item 5 other cashier"}', 1, 1),
  ('bf000000-0000-4000-8000-000000000004', 9004, 'device_revoked', '{"device_id":"5f000000-0000-4000-8000-000000000012","generation":1}', 1, 1);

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

select pg_temp.as_user('2f000000-0000-4000-8000-000000000011');
select is((select public.sync_admin_android_dataset() ->> 'dataset'), 'admin_android', 'an authorized administrator Android device receives the administrator dataset');
select ok((select public.sync_admin_android_dataset() -> 'costs') is not null, 'the administrator Android dataset includes costs');
select ok((select public.sync_admin_android_dataset()::text like '%Dataset draft tea%'), 'the administrator Android dataset includes drafts');
select throws_ok($$select public.sync_staff_android_dataset()$$, '42501', 'device_unauthorized', 'an administrator Android device cannot retrieve the staff dataset');
select is((select public.sync_snapshot() ->> 'error'), 'device_unauthorized', 'administrator Android still cannot retrieve the Windows snapshot');
select throws_ok($$select public.sync_pull(0)$$, '42501', 'device_unauthorized', 'administrator Android still cannot use the Windows pull');
select throws_ok($$select public.sync_push('[]'::jsonb)$$, '42501', 'device_unauthorized', 'administrator Android still cannot push');

reset role;
select pg_temp.as_user('2f000000-0000-4000-8000-000000000012');
select is((select public.sync_staff_android_dataset() ->> 'dataset'), 'staff_android', 'an authorized staff Android device receives the staff dataset');
select ok((select public.sync_staff_android_dataset()::text like '%Dataset crackers%'), 'the staff dataset includes the active product');
select ok((select public.sync_staff_android_dataset()::text like '%1500%'), 'the staff dataset includes the selling price');
select ok((select public.sync_staff_android_dataset()::text not like '%cost_centavos%'), 'the staff dataset omits cost fields');
select ok((select public.sync_staff_android_dataset()::text not like '%Dataset draft tea%'), 'the staff dataset omits drafts');
select ok((select public.sync_staff_android_dataset()::text not like '%private-import.csv%'), 'the staff dataset omits import information');
select ok((select public.sync_staff_android_dataset()::text not like '%Item 5 other cashier%'), 'the staff dataset omits the other employee');
select ok((select public.sync_staff_android_dataset()::text like '%Item 5 dataset cashier%'), 'the staff dataset includes the bound employee');
select is(
  (select jsonb_array_length(public.sync_staff_android_dataset() -> 'counts')),
  1,
  'the staff dataset includes only that employee''s count submissions'
);
select throws_ok($$select public.sync_admin_android_dataset()$$, '42501', 'device_unauthorized', 'a staff Android device cannot retrieve the administrator dataset');
select throws_ok($$select * from public.product_costs$$, '42501', 'permission denied for table product_costs', 'staff Android cannot select cost rows');
select is((select count(*) from public.products where status = 'draft'), 0::bigint, 'staff Android cannot select drafts');
select is((select count(*) from public.import_jobs), 0::bigint, 'staff Android cannot select import jobs');
select is((select count(*) from public.stock_movements), 0::bigint, 'staff Android cannot select stock movements');
select is((select count(*) from public.kiosk_devices), 0::bigint, 'staff Android cannot select device rows');
select is((select count(*) from public.attendance_shifts), 0::bigint, 'a staff Android device principal cannot read attendance tables directly');
select is((select count(*) from public.count_submissions), 0::bigint, 'a staff Android device principal cannot read count tables directly');
select is(
  (select jsonb_array_length(public.sync_staff_android_dataset() -> 'attendance' -> 'shifts')),
  1,
  'the staff dataset still returns that employee''s own attendance'
);

select is(
  (select count(*) from jsonb_array_elements(public.sync_android_pull(9000) -> 'commands') command where command ->> 'cursor' in ('9001', '9002', '9003', '9004')),
  4::bigint,
  'staff Android pull keeps the contiguous command stream'
);
select is(
  (select command -> 'payload' from jsonb_array_elements(public.sync_android_pull(9000) -> 'commands') command where command ->> 'cursor' = '9001'),
  '{}'::jsonb,
  'staff Android pull redacts a cost command'
);
select ok(
  (select (command -> 'payload') ? 'cost_centavos' from jsonb_array_elements(public.sync_android_pull(9000) -> 'commands') command where command ->> 'cursor' = '9001') is not true,
  'staff Android pull cost redaction includes no cost field'
);
select is(
  (select command ->> 'eligible' from jsonb_array_elements(public.sync_android_pull(9000) -> 'commands') command where command ->> 'cursor' = '9002'),
  'true',
  'staff Android pull keeps the bound employee command eligible'
);
select is(
  (select command -> 'payload' from jsonb_array_elements(public.sync_android_pull(9000) -> 'commands') command where command ->> 'cursor' = '9003'),
  '{}'::jsonb,
  'staff Android pull redacts another employee command'
);
select throws_ok(
  $$select public.sync_android_ack(array['bf000000-0000-4000-8000-000000000001']::uuid[])$$,
  '42501',
  'command_ineligible',
  'staff Android cannot acknowledge a redacted cost command'
);
select is(
  (select public.sync_android_ack(array['bf000000-0000-4000-8000-000000000002']::uuid[]) ->> 'ok'),
  'true',
  'staff Android can acknowledge an eligible self command'
);

reset role;
select pg_temp.as_user('2f000000-0000-4000-8000-000000000013');
select ok((select public.sync_staff_android_dataset()::text like '%Item 5 other cashier%'), 'the other staff device receives its own employee row');
select ok((select public.sync_staff_android_dataset()::text not like '%Item 5 dataset cashier%'), 'the other staff device does not receive the first cashier');

reset role;
select pg_temp.as_user('2f000000-0000-4000-8000-000000000014');
select throws_ok($$select public.sync_staff_android_dataset()$$, '42501', 'device_unauthorized', 'a pending device receives no staff dataset');
reset role;
select pg_temp.as_user('2f000000-0000-4000-8000-000000000015');
select throws_ok($$select public.sync_staff_android_dataset()$$, '42501', 'device_unauthorized', 'a disabled device receives no staff dataset');
reset role;
select pg_temp.as_user('2f000000-0000-4000-8000-000000000016');
select throws_ok($$select public.sync_staff_android_dataset()$$, '42501', 'device_unauthorized', 'a revoked device receives no staff dataset');
reset role;
select pg_temp.as_user('2f000000-0000-4000-8000-000000000017');
select throws_ok($$select public.sync_staff_android_dataset()$$, '42501', 'device_unauthorized', 'an unbound Android device receives no staff dataset');

reset role;
select pg_temp.as_user('2f000000-0000-4000-8000-000000000018');
select is((select public.sync_snapshot() ->> 'device_id'), '5f000000-0000-4000-8000-000000000018', 'the Windows kiosk snapshot remains available');
select throws_ok($$select public.sync_android_pull(0)$$, '42501', 'device_unauthorized', 'the Windows kiosk cannot use the Android pull');

reset role;
select pg_temp.as_user('2f000000-0000-4000-8000-000000000002');
select throws_ok($$select public.sync_staff_android_dataset()$$, '42501', 'device_unauthorized', 'a staff person JWT cannot retrieve the staff Android dataset');
select is((select count(*) from public.products where name = 'Dataset draft tea'), 0::bigint, 'a staff person JWT still cannot read drafts');

reset role;
select pg_temp.as_user('2f000000-0000-4000-8000-000000000001');
select is((select count(*) from public.products where name = 'Dataset draft tea'), 1::bigint, 'hosted administrator draft access remains available');
select throws_ok($$select public.sync_admin_android_dataset()$$, '42501', 'device_unauthorized', 'a hosted administrator person JWT cannot retrieve the Android dataset');

reset role;
select is((select schema_version from public.app_compatibility where id = 1), 1, 'schema_version remains 1');

select * from finish();
rollback;
