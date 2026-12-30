begin;

select no_plan();

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
) values
  ('00000000-0000-4000-8000-000000000000', '2a000000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'item5c-admin@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2a000000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'item5c-staff@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2a000000-0000-4000-8000-000000000011', 'authenticated', 'authenticated', 'item5c-staff-phone@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2a000000-0000-4000-8000-000000000012', 'authenticated', 'authenticated', 'item5c-revoked-phone@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2a000000-0000-4000-8000-000000000013', 'authenticated', 'authenticated', 'item5c-kiosk@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '');

insert into public.profiles (id, auth_user_id, role, display_name) values
  ('3a000000-0000-4000-8000-000000000001', '2a000000-0000-4000-8000-000000000001', 'admin', 'Item 5 credential owner'),
  ('3a000000-0000-4000-8000-000000000002', '2a000000-0000-4000-8000-000000000002', 'staff', 'Item 5 credential cashier');
insert into public.employees (id, profile_id) values
  ('4a000000-0000-4000-8000-000000000001', '3a000000-0000-4000-8000-000000000001'),
  ('4a000000-0000-4000-8000-000000000002', '3a000000-0000-4000-8000-000000000002');
insert into public.kiosk_devices (id, auth_user_id, label, device_class, activation_state, origin_enabled, bound_profile_id, bound_credential_epoch) values
  ('5a000000-0000-4000-8000-000000000011', '2a000000-0000-4000-8000-000000000011', 'Credential staff phone', 'staff_android', 'active', false, '3a000000-0000-4000-8000-000000000002', 1),
  ('5a000000-0000-4000-8000-000000000012', '2a000000-0000-4000-8000-000000000012', 'Revoked staff phone', 'staff_android', 'disabled', false, '3a000000-0000-4000-8000-000000000002', 1),
  ('5a000000-0000-4000-8000-000000000013', '2a000000-0000-4000-8000-000000000013', 'Credential kiosk', 'windows_kiosk', 'active', true, null, null);
update public.kiosk_devices set revoked_at = now() where id = '5a000000-0000-4000-8000-000000000012';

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

update auth.users
set encrypted_password = 'changed-not-a-copied-hash'
where id = '2a000000-0000-4000-8000-000000000002';
select is(
  (select credential_epoch from public.profiles where id = '3a000000-0000-4000-8000-000000000002'),
  2,
  'a server password change advances the credential epoch without a second client request'
);
select is(
  (select password_rotation_recorded from public.profiles where id = '3a000000-0000-4000-8000-000000000002'),
  true,
  'the password trigger records that rotation already happened'
);

select pg_temp.as_user('2a000000-0000-4000-8000-000000000002');
select is(
  (select public.record_credential_rotation() ->> 'credential_epoch'),
  '2',
  'a later rotation call does not increment the epoch a second time'
);

reset role;
select pg_temp.as_user('2a000000-0000-4000-8000-000000000011');
select throws_ok($$select public.sync_staff_android_dataset()$$, '42501', 'device_unauthorized', 'a staff Android device loses dataset access after the bound credential epoch changes');
select is(
  (select public.sync_device_access_status() ->> 'reason'),
  'credential_stale',
  'the revoked-or-stale device can still learn a minimal denial reason'
);
select ok(
  (select public.sync_device_access_status()::text not like '%cost_centavos%'),
  'the device denial payload includes no cost field'
);

reset role;
select pg_temp.as_user('2a000000-0000-4000-8000-000000000012');
select throws_ok($$select public.sync_staff_android_dataset()$$, '42501', 'device_unauthorized', 'a revoked Android device receives no staff dataset');
select is((select public.sync_device_access_status() ->> 'reason'), 'revoked', 'a revoked Android device learns that it is revoked');
select is((select public.sync_device_access_status() ->> 'access'), 'denied', 'a revoked Android device is denied');
select ok((select public.sync_device_access_status() ? 'products') is not true, 'revocation communication includes no product dataset');

reset role;
select pg_temp.as_user('2a000000-0000-4000-8000-000000000001');
select is((select public.hosted_session_status() ->> 'ok'), 'true', 'a current administrator session remains authorized');
select is(
  (select public.admin_set_employee_role('3a000000-0000-4000-8000-000000000002', 'admin') ->> 'ok'),
  'true',
  'an administrator can still change another employee role'
);
reset role;
select is(
  (select credential_epoch from public.profiles where id = '3a000000-0000-4000-8000-000000000002'),
  3,
  'a role change advances the credential epoch'
);

select pg_temp.as_user('2a000000-0000-4000-8000-000000000013');
select is((select public.sync_snapshot() ->> 'device_id'), '5a000000-0000-4000-8000-000000000013', 'the Windows kiosk snapshot remains available after credential enforcement');
select is((select public.sync_device_access_status() ->> 'access'), 'active', 'an active Windows kiosk can read its own minimal access status');

reset role;
select is((select schema_version from public.app_compatibility where id = 1), 1, 'schema_version remains 1');

select * from finish();
rollback;
