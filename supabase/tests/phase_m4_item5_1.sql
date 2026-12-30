begin;

select no_plan();

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
) values
  ('00000000-0000-4000-8000-000000000000', '2f000000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'item51-admin@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2f000000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'item51-staff@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2f000000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'item51-staff-b@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2f000000-0000-4000-8000-000000000011', 'authenticated', 'authenticated', 'item51-device-a@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2f000000-0000-4000-8000-000000000012', 'authenticated', 'authenticated', 'item51-device-b@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2f000000-0000-4000-8000-000000000013', 'authenticated', 'authenticated', 'item51-device-c@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2f000000-0000-4000-8000-000000000014', 'authenticated', 'authenticated', 'item51-device-d@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2f000000-0000-4000-8000-000000000015', 'authenticated', 'authenticated', 'item51-kiosk@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2f000000-0000-4000-8000-000000000016', 'authenticated', 'authenticated', 'item51-device-e@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '');

insert into public.profiles (id, auth_user_id, role, display_name) values
  ('3f000000-0000-4000-8000-000000000001', '2f000000-0000-4000-8000-000000000001', 'admin', 'Item 5.1 owner'),
  ('3f000000-0000-4000-8000-000000000002', '2f000000-0000-4000-8000-000000000002', 'staff', 'Item 5.1 cashier'),
  ('3f000000-0000-4000-8000-000000000003', '2f000000-0000-4000-8000-000000000003', 'staff', 'Item 5.1 second cashier');
insert into public.employees (id, profile_id) values
  ('4f000000-0000-4000-8000-000000000001', '3f000000-0000-4000-8000-000000000001'),
  ('4f000000-0000-4000-8000-000000000002', '3f000000-0000-4000-8000-000000000002'),
  ('4f000000-0000-4000-8000-000000000003', '3f000000-0000-4000-8000-000000000003');
insert into public.kiosk_devices (id, auth_user_id, label, device_class, activation_state, origin_enabled)
values ('5f000000-0000-4000-8000-000000000015', '2f000000-0000-4000-8000-000000000015', 'Item 5.1 kiosk', 'windows_kiosk', 'active', true);

create function pg_temp.ensure_session(p_user uuid, p_created timestamptz default now()) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  sid uuid;
begin
  sid := gen_random_uuid();
  insert into auth.sessions (id, user_id, created_at, updated_at) values (sid, p_user, p_created, p_created);
  return sid;
end $$;

create function pg_temp.as_user(p_user uuid, p_session uuid default null) returns void language plpgsql as $$
declare
  sid uuid;
begin
  sid := coalesce(p_session, pg_temp.ensure_session(p_user));
  perform set_config('request.jwt.claim.sub', p_user::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated', 'session_id', sid)::text, true);
  execute 'set local role authenticated';
end $$;

create function pg_temp.as_user_without_session(p_user uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', p_user::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
end $$;

create temporary table item51_codes (
  name text primary key,
  body jsonb
);
grant select, insert, update on item51_codes to authenticated;

select pg_temp.as_user('2f000000-0000-4000-8000-000000000001');
select is((select public.hosted_session_status() ->> 'ok'), 'true', 'a current administrator session remains authorized');
select is((select public.admin_list_devices() @> jsonb_build_array(jsonb_build_object('device_class', 'windows_kiosk'))), true, 'an administrator with a current session can still list devices');

reset role;
select pg_temp.as_user_without_session('2f000000-0000-4000-8000-000000000001');
select is((select public.hosted_session_status() ->> 'error'), 'session_stale', 'a missing session identifier is refused');
select throws_ok($$select public.admin_list_devices()$$, '42501', 'admin_required', 'administrator RPCs refuse a missing session identifier');
select throws_ok(
  $$select public.request_own_device_registration('Missing session phone')$$,
  '42501',
  'active_account_required',
  'person registration refuses a missing session identifier'
);

reset role;
select pg_temp.as_user('2f000000-0000-4000-8000-000000000002');
insert into item51_codes(name, body)
select 'person', public.request_own_device_registration('Cashier phone');
select is((select body ->> 'ok' from item51_codes where name = 'person'), 'true', 'an authenticated person can request registration');
reset role;
select ok((select pairing_expires_at > now() and pairing_expires_at <= now() + interval '15 minutes' from public.device_registration_requests where id = (select (body ->> 'request_id')::uuid from item51_codes where name = 'person')), 'an unused pairing code receives a 15-minute lifetime');
select ok((select approval_expires_at > now() + interval '23 hours' from public.device_registration_requests where id = (select (body ->> 'request_id')::uuid from item51_codes where name = 'person')), 'administrator approval receives a separate 24-hour lifetime');

reset role;
update public.device_registration_requests
set pairing_expires_at = now() - interval '1 minute'
where id = (select (body ->> 'request_id')::uuid from item51_codes where name = 'person');
select pg_temp.as_user('2f000000-0000-4000-8000-000000000011');
select is(
  (select public.claim_device_registration((select body ->> 'pairing_code' from item51_codes where name = 'person')) ->> 'error'),
  'pairing_expired',
  'an expired pairing code is refused'
);
reset role;
select is(
  (select status from public.device_registration_requests where id = (select (body ->> 'request_id')::uuid from item51_codes where name = 'person')),
  'expired',
  'an expired pairing request is closed'
);

reset role;
select pg_temp.as_user('2f000000-0000-4000-8000-000000000002');
insert into item51_codes(name, body)
select 'reissue', public.request_own_device_registration('Cashier phone again');
select is((select body ->> 'ok' from item51_codes where name = 'reissue'), 'true', 'a person can request a fresh registration after expiration');

reset role;
select pg_temp.as_user('2f000000-0000-4000-8000-000000000001');
select is(
  (select public.admin_cancel_device_registration((select (body ->> 'request_id')::uuid from item51_codes where name = 'reissue')) ->> 'ok'),
  'true',
  'an administrator can cancel a pending registration'
);
select is(
  (select public.admin_cancel_device_registration((select (body ->> 'request_id')::uuid from item51_codes where name = 'reissue')) ->> 'duplicate'),
  'true',
  'cancelling an already cancelled registration is idempotent'
);
reset role;
select pg_temp.as_user('2f000000-0000-4000-8000-000000000012');
select is(
  (select public.claim_device_registration((select body ->> 'pairing_code' from item51_codes where name = 'reissue')) ->> 'error'),
  'pairing_invalid',
  'a cancelled pairing code cannot be reused'
);

reset role;
select pg_temp.as_user('2f000000-0000-4000-8000-000000000001');
insert into item51_codes(name, body)
select 'admin', public.admin_create_device_registration('3f000000-0000-4000-8000-000000000002', 'staff_android', 'Admin phone');
select is((select body ->> 'ok' from item51_codes where name = 'admin'), 'true', 'an administrator can reissue a registration after cancellation');
select is(
  (select public.admin_refuse_device_registration((select (body ->> 'request_id')::uuid from item51_codes where name = 'admin')) ->> 'status'),
  'refused',
  'an administrator can refuse a pending registration'
);

reset role;
select pg_temp.as_user('2f000000-0000-4000-8000-000000000001');
insert into item51_codes(name, body)
select 'claimable', public.admin_create_device_registration('3f000000-0000-4000-8000-000000000002', 'staff_android', 'Claimable phone');
reset role;
select pg_temp.as_user('2f000000-0000-4000-8000-000000000013');
select is(
  (select public.claim_device_registration((select body ->> 'pairing_code' from item51_codes where name = 'claimable')) ->> 'ok'),
  'true',
  'a device can claim a current pairing code'
);
select is(
  (select public.claim_device_registration((select body ->> 'pairing_code' from item51_codes where name = 'claimable')) ->> 'duplicate'),
  'true',
  'the same device can retry a successful claim'
);

reset role;
select pg_temp.as_user('2f000000-0000-4000-8000-000000000001');
select is(
  (select public.admin_disable_device((select device_id from public.device_registration_requests where id = (select (body ->> 'request_id')::uuid from item51_codes where name = 'claimable'))) ->> 'ok'),
  'true',
  'an administrator can disable a pending claimed device'
);
reset role;
select is(
  (select activation_state from public.kiosk_devices where auth_user_id = '2f000000-0000-4000-8000-000000000013'),
  'disabled',
  'the pending device stays disabled'
);
select is(
  (select status from public.device_registration_requests where id = (select (body ->> 'request_id')::uuid from item51_codes where name = 'claimable')),
  'cancelled',
  'disablement closes the outstanding registration'
);
select pg_temp.as_user('2f000000-0000-4000-8000-000000000001');
select is(
  (select public.admin_approve_device_registration(
      (select (body ->> 'request_id')::uuid from item51_codes where name = 'claimable'),
      'staff_android',
      '3f000000-0000-4000-8000-000000000002'
    ) ->> 'error'),
  'request_not_pending',
  'a stale approval cannot reactivate a disabled pending device'
);
reset role;
select is(
  (select activation_state from public.kiosk_devices where auth_user_id = '2f000000-0000-4000-8000-000000000013'),
  'disabled',
  'the disabled pending device remains disabled after a stale approval'
);

reset role;
select pg_temp.as_user('2f000000-0000-4000-8000-000000000001');
insert into item51_codes(name, body)
select 'revoke-pending', public.admin_create_device_registration('3f000000-0000-4000-8000-000000000003', 'staff_android', 'Revoke pending phone');
reset role;
select pg_temp.as_user('2f000000-0000-4000-8000-000000000014');
select is(
  (select public.claim_device_registration((select body ->> 'pairing_code' from item51_codes where name = 'revoke-pending')) ->> 'ok'),
  'true',
  'a second device can claim a current pairing code'
);
reset role;
select pg_temp.as_user('2f000000-0000-4000-8000-000000000001');
select is(
  (select public.admin_revoke_device((select device_id from public.device_registration_requests where id = (select (body ->> 'request_id')::uuid from item51_codes where name = 'revoke-pending'))) ->> 'ok'),
  'true',
  'an administrator can revoke a pending claimed device'
);
reset role;
select is(
  (select revoked_at is not null and activation_state = 'disabled' from public.kiosk_devices where auth_user_id = '2f000000-0000-4000-8000-000000000014'),
  true,
  'the pending device stays revoked'
);
select pg_temp.as_user('2f000000-0000-4000-8000-000000000001');
select is(
  (select public.admin_approve_device_registration(
      (select (body ->> 'request_id')::uuid from item51_codes where name = 'revoke-pending'),
      'staff_android',
      '3f000000-0000-4000-8000-000000000003'
    ) ->> 'error'),
  'request_not_pending',
  'a stale approval cannot reactivate a revoked pending device'
);

reset role;
select pg_temp.as_user('2f000000-0000-4000-8000-000000000016');
select is((select public.request_device_registration('Approved phone') ->> 'ok'), 'true', 'a device principal can still request registration');
reset role;
select pg_temp.as_user('2f000000-0000-4000-8000-000000000001');
select is(
  (select public.admin_approve_device_registration(
      (select id from public.device_registration_requests where device_auth_user_id = '2f000000-0000-4000-8000-000000000016' and status = 'pending'),
      'staff_android',
      '3f000000-0000-4000-8000-000000000002'
    ) ->> 'ok'),
  'true',
  'approval still requires and accepts an eligible pending device'
);
reset role;
select is(
  (select origin_enabled from public.kiosk_devices where auth_user_id = '2f000000-0000-4000-8000-000000000016'),
  true,
  'staff approval enables the authorized staff Android origin'
);

reset role;
select pg_temp.as_user('2f000000-0000-4000-8000-000000000001');
insert into item51_codes(name, body)
select 'second-phone', public.admin_create_device_registration('3f000000-0000-4000-8000-000000000002', 'staff_android', 'Second staff phone');
reset role;
select pg_temp.as_user('2f000000-0000-4000-8000-000000000011');
select is(
  (select public.claim_device_registration((select body ->> 'pairing_code' from item51_codes where name = 'second-phone')) ->> 'ok'),
  'true',
  'another device can be registered for the same person'
);
reset role;
select pg_temp.as_user('2f000000-0000-4000-8000-000000000001');
select is(
  (select public.admin_approve_device_registration(
      (select (body ->> 'request_id')::uuid from item51_codes where name = 'second-phone'),
      'staff_android',
      '3f000000-0000-4000-8000-000000000002'
    ) ->> 'ok'),
  'true',
  'a second device for the same person can be approved'
);
select is(
  (select public.admin_replace_device(
      (select id from public.kiosk_devices where auth_user_id = '2f000000-0000-4000-8000-000000000016'),
      ''
    ) ->> 'error'),
  'label_required',
  'replacement refuses an empty label before revoking the current phone'
);
reset role;
select is(
  (select revoked_at is null and activation_state = 'active' from public.kiosk_devices where auth_user_id = '2f000000-0000-4000-8000-000000000016'),
  true,
  'failed replacement validation leaves the current phone active'
);
select is(
  (select activation_state from public.kiosk_devices where auth_user_id = '2f000000-0000-4000-8000-000000000011'),
  'active',
  'replacing one phone does not change the other phone bound to the same person'
);

reset role;
select pg_temp.ensure_session('2f000000-0000-4000-8000-000000000002', now() - interval '2 minutes');
update public.profiles
set credentials_changed_at = now() - interval '1 minute',
    credential_epoch = credential_epoch + 1
where id = '3f000000-0000-4000-8000-000000000002';
select pg_temp.as_user(
  '2f000000-0000-4000-8000-000000000002',
  (select id from auth.sessions where user_id = '2f000000-0000-4000-8000-000000000002' order by created_at asc limit 1)
);
select throws_ok(
  $$select public.request_own_device_registration('Stale cashier phone')$$,
  '42501',
  'active_account_required',
  'a stale person session cannot request registration after a credential change'
);
select is((select count(*) from public.profiles), 0::bigint, 'a stale staff session cannot read person rows');

reset role;
select pg_temp.as_user('2f000000-0000-4000-8000-000000000002');
select is(
  (select public.request_own_device_registration('Fresh cashier phone') ->> 'ok'),
  'true',
  'a fresh legitimate sign-in restores person registration'
);

reset role;
select pg_temp.as_user('2f000000-0000-4000-8000-000000000001');
select is(
  (select public.admin_disable_employee('3f000000-0000-4000-8000-000000000003') ->> 'ok'),
  'true',
  'an administrator can disable an employee'
);
reset role;
select pg_temp.as_user('2f000000-0000-4000-8000-000000000003');
select throws_ok(
  $$select public.request_own_device_registration('Disabled cashier phone')$$,
  '42501',
  'active_account_required',
  'a disabled employee cannot request registration'
);

reset role;
select pg_temp.as_user('2f000000-0000-4000-8000-000000000001');
select is(
  (select public.admin_set_employee_role('3f000000-0000-4000-8000-000000000002', 'admin') ->> 'ok'),
  'true',
  'an administrator can still change another employee role'
);

reset role;
select pg_temp.as_user('2f000000-0000-4000-8000-000000000015');
select is((select public.sync_snapshot() ->> 'device_id'), '5f000000-0000-4000-8000-000000000015', 'the Windows kiosk snapshot remains available');

reset role;
select is((select count(*) from public.device_lifecycle_audit where details ? 'pairing_code'), 0::bigint, 'lifecycle audit still omits pairing codes');
select is((select schema_version from public.app_compatibility where id = 1), 1, 'schema_version remains 1');

select * from finish();
rollback;
