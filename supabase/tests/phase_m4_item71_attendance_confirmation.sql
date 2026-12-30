begin;

select no_plan();

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
) values
  ('00000000-0000-4000-8000-000000000000', '2d000000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'item71-admin@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2d000000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'item71-staff@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2d000000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'item71-staff-b@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2d000000-0000-4000-8000-000000000012', 'authenticated', 'authenticated', 'item71-staff-phone@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '');

insert into public.profiles (id, auth_user_id, role, display_name) values
  ('3d000000-0000-4000-8000-000000000001', '2d000000-0000-4000-8000-000000000001', 'admin', 'Item 71 owner'),
  ('3d000000-0000-4000-8000-000000000002', '2d000000-0000-4000-8000-000000000002', 'staff', 'Item 71 cashier'),
  ('3d000000-0000-4000-8000-000000000003', '2d000000-0000-4000-8000-000000000003', 'staff', 'Item 71 other cashier');
insert into public.employees (id, profile_id) values
  ('4d000000-0000-4000-8000-000000000001', '3d000000-0000-4000-8000-000000000001'),
  ('4d000000-0000-4000-8000-000000000002', '3d000000-0000-4000-8000-000000000002'),
  ('4d000000-0000-4000-8000-000000000003', '3d000000-0000-4000-8000-000000000003');

insert into public.kiosk_devices (id, auth_user_id, label, device_class, activation_state, origin_enabled, bound_profile_id, bound_credential_epoch) values
  ('5d000000-0000-4000-8000-000000000012', '2d000000-0000-4000-8000-000000000012', 'Item 71 staff phone', 'staff_android', 'active', true, '3d000000-0000-4000-8000-000000000002', 1);

insert into public.categories (id, name)
values ('9d000000-0000-4000-8000-000000000001', 'Item 71 category');

select set_config('app.stock_write', 'on', true);
insert into public.products (id, sku, status, name, source_label, base_unit, location_id, selling_price_centavos, category_id, record_version)
values ('6d000000-0000-4000-8000-000000000001', 'SYL-07101', 'active', 'Item 71 noodles', 'Item 71 noodles', 'piece', '10000000-0000-4000-8000-000000000001', 1800, '9d000000-0000-4000-8000-000000000001', 1);
insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision)
values ('6d000000-0000-4000-8000-000000000001', 4, true, 1);
insert into public.product_costs (product_id, cost_centavos)
values ('6d000000-0000-4000-8000-000000000001', 900);
select set_config('app.stock_write', 'off', true);

insert into public.attendance_shifts (id, employee_id, clock_in_at, clock_out_at, record_version) values
  ('8d000000-0000-4000-8000-000000000001', '4d000000-0000-4000-8000-000000000002', '2026-12-27T00:00:00Z', '2026-12-27T08:00:00Z', 1),
  ('8d000000-0000-4000-8000-000000000002', '4d000000-0000-4000-8000-000000000002', '2026-12-28T00:00:00Z', null, 1),
  ('8d000000-0000-4000-8000-000000000003', '4d000000-0000-4000-8000-000000000003', '2026-12-27T01:00:00Z', '2026-12-27T09:00:00Z', 1),
  ('8d000000-0000-4000-8000-000000000004', '4d000000-0000-4000-8000-000000000001', '2026-12-27T02:00:00Z', '2026-12-27T06:00:00Z', 1);

insert into public.attendance_breaks (id, shift_id, started_at, ended_at)
values ('7d000000-0000-4000-8000-000000000002', '8d000000-0000-4000-8000-000000000002', '2026-12-28T02:00:00Z', null);

create function pg_temp.ensure_session(p_user uuid) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  sid uuid;
begin
  sid := gen_random_uuid();
  insert into auth.sessions (id, user_id, created_at, updated_at) values (sid, p_user, now(), now());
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

select pg_temp.as_user('2d000000-0000-4000-8000-000000000002');
select throws_ok(
  $$select public.confirm_attendance_shift('8d000000-0000-4000-8000-000000000001', 1)$$,
  '42501',
  'admin_required',
  'an employee cannot confirm attendance'
);
select is((select count(*) from public.attendance_confirmations), 0::bigint, 'a refused employee confirmation writes nothing');

reset role;
select pg_temp.as_user('2d000000-0000-4000-8000-000000000001');
select is((select public.confirm_attendance_shift('8d000000-0000-4000-8000-000000000002', 1) ->> 'ok'), 'false', 'an incomplete shift cannot be confirmed');
select is((select public.confirm_attendance_shift('8d000000-0000-4000-8000-000000000004', 1) ->> 'ok'), 'false', 'an administrator cannot confirm their own attendance');
select is((select public.confirm_attendance_shift('8d000000-0000-4000-8000-000000000001', 99) ->> 'ok'), 'false', 'a stale record version is refused');
select is((select public.confirm_attendance_shift('8d000000-0000-4000-8000-000000000001', 1) ->> 'ok'), 'true', 'an administrator can confirm an eligible completed shift');
select is((select confirmed_by from public.attendance_confirmations where shift_id = '8d000000-0000-4000-8000-000000000001' and invalidated_at is null), '3d000000-0000-4000-8000-000000000001'::uuid, 'confirmation keeps the administrator identity');
select ok((select confirmed_at is not null from public.attendance_confirmations where shift_id = '8d000000-0000-4000-8000-000000000001' and invalidated_at is null), 'confirmation keeps the confirmation time');
select is((select public.confirm_attendance_shift('8d000000-0000-4000-8000-000000000001', 1) ->> 'duplicate'), 'true', 'a repeated confirmation of the same facts is idempotent');
select is((select count(*) from public.attendance_confirmations where shift_id = '8d000000-0000-4000-8000-000000000001' and invalidated_at is null), 1::bigint, 'duplicate confirmation does not create a second active row');

reset role;
update public.attendance_shifts
set clock_out_at = '2026-12-27T08:30:00Z', record_version = 2
where id = '8d000000-0000-4000-8000-000000000001';
select ok((select invalidated_at is not null from public.attendance_confirmations where shift_id = '8d000000-0000-4000-8000-000000000001'), 'a later attendance change invalidates the obsolete confirmation');
select is((select clock_out_at from public.attendance_shifts where id = '8d000000-0000-4000-8000-000000000001'), '2026-12-27T08:30:00Z'::timestamptz, 'the original shift row keeps the corrected clock-out');

select pg_temp.as_user('2d000000-0000-4000-8000-000000000001');
select is((select public.confirm_attendance_shift('8d000000-0000-4000-8000-000000000001', 1) ->> 'ok'), 'false', 'a stale confirmation cannot confirm the changed shift');
select is((select public.confirm_attendance_shift('8d000000-0000-4000-8000-000000000001', 2) ->> 'ok'), 'true', 'the changed completed shift can be confirmed again');
select is((select count(*) from public.attendance_confirmations where shift_id = '8d000000-0000-4000-8000-000000000001'), 2::bigint, 'historical confirmation evidence is preserved');

reset role;
select pg_temp.as_user('2d000000-0000-4000-8000-000000000012');
select ok((select public.sync_staff_android_dataset()::text like '%Item 71 category%'), 'the staff dataset includes the authorized product category');
select ok((select public.sync_staff_android_dataset()::text not like '%cost_centavos%'), 'the staff dataset still omits buying costs');
select ok((select public.sync_staff_android_dataset()::text not like '%Item 71 other cashier%'), 'the staff dataset still omits the other employee');
select ok((select public.sync_staff_android_dataset()::text like '%"confirmed": true%' or public.sync_staff_android_dataset()::text like '%"confirmed":true%'), 'the staff dataset reports a genuine confirmation');

reset role;
select pg_temp.as_user('2d000000-0000-4000-8000-000000000002');
select is((select count(*) from public.attendance_confirmations where employee_id = '4d000000-0000-4000-8000-000000000003'), 0::bigint, 'an employee cannot read another employee confirmation');
select ok((select count(*) from public.attendance_confirmations where employee_id = '4d000000-0000-4000-8000-000000000002') >= 1, 'an employee can read their own confirmation');

select * from finish();
rollback;
