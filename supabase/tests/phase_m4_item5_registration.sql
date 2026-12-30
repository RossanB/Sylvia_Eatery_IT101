begin;

select no_plan();

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
) values
  ('00000000-0000-4000-8000-000000000000', '2e000000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'item5-admin@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2e000000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'item5-staff@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2e000000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'item5-staff-b@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2e000000-0000-4000-8000-000000000011', 'authenticated', 'authenticated', 'item5-device-a@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2e000000-0000-4000-8000-000000000012', 'authenticated', 'authenticated', 'item5-device-b@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2e000000-0000-4000-8000-000000000013', 'authenticated', 'authenticated', 'item5-device-c@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2e000000-0000-4000-8000-000000000014', 'authenticated', 'authenticated', 'item5-device-d@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2e000000-0000-4000-8000-000000000015', 'authenticated', 'authenticated', 'item5-kiosk@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2e000000-0000-4000-8000-000000000016', 'authenticated', 'authenticated', 'item5-device-e@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '');

insert into public.profiles (id, auth_user_id, role, display_name) values
  ('3e000000-0000-4000-8000-000000000001', '2e000000-0000-4000-8000-000000000001', 'admin', 'Item 5 owner'),
  ('3e000000-0000-4000-8000-000000000002', '2e000000-0000-4000-8000-000000000002', 'staff', 'Item 5 cashier'),
  ('3e000000-0000-4000-8000-000000000003', '2e000000-0000-4000-8000-000000000003', 'staff', 'Item 5 second cashier');
insert into public.employees (id, profile_id) values
  ('4e000000-0000-4000-8000-000000000001', '3e000000-0000-4000-8000-000000000001'),
  ('4e000000-0000-4000-8000-000000000002', '3e000000-0000-4000-8000-000000000002'),
  ('4e000000-0000-4000-8000-000000000003', '3e000000-0000-4000-8000-000000000003');
insert into public.kiosk_devices (id, auth_user_id, label, device_class, activation_state, origin_enabled)
values ('5e000000-0000-4000-8000-000000000015', '2e000000-0000-4000-8000-000000000015', 'Item 5 kiosk', 'windows_kiosk', 'active', true);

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

create temporary table item5_codes (
  name text primary key,
  body jsonb
);
grant select, insert, update on item5_codes to authenticated;

select pg_temp.as_user('2e000000-0000-4000-8000-000000000011');
select is(
  (select public.request_device_registration('Owner phone') ->> 'ok'),
  'true',
  'a device principal can request pending registration'
);
reset role;
select is(
  (select device_class || ':' || activation_state || ':' || origin_enabled::text || ':' || coalesce(bound_profile_id::text, '')
   from public.kiosk_devices where auth_user_id = '2e000000-0000-4000-8000-000000000011'),
  'unclassified:pending:false:',
  'a device-initiated request stays unclassified, pending, unbound, and origin-disabled'
);
select pg_temp.as_user('2e000000-0000-4000-8000-000000000011');
select is(
  (select public.request_device_registration('Owner phone') ->> 'duplicate'),
  'true',
  'a duplicate pending device registration is idempotent'
);
select throws_ok(
  $$select public.admin_approve_device_registration(
      (select id from public.device_registration_requests where device_auth_user_id = '2e000000-0000-4000-8000-000000000011'),
      'admin_android',
      '3e000000-0000-4000-8000-000000000001'
    )$$,
  '42501',
  'admin_required',
  'a device principal cannot approve its own registration'
);

reset role;
select pg_temp.as_user('2e000000-0000-4000-8000-000000000002');
select throws_ok(
  $$select public.admin_approve_device_registration(
      (select id from public.device_registration_requests where device_auth_user_id = '2e000000-0000-4000-8000-000000000011'),
      'staff_android',
      '3e000000-0000-4000-8000-000000000002'
    )$$,
  '42501',
  'admin_required',
  'staff cannot approve a device registration'
);
select throws_ok(
  $$select public.request_device_registration('Staff pretending to be a device')$$,
  '42501',
  'device_registration_refused',
  'a person principal cannot open a device-initiated registration'
);

reset role;
select pg_temp.as_user('2e000000-0000-4000-8000-000000000001');
select is(
  (select public.admin_approve_device_registration(
      (select id from public.device_registration_requests where device_auth_user_id = '2e000000-0000-4000-8000-000000000011' and status = 'pending'),
      'admin_android',
      '3e000000-0000-4000-8000-000000000001'
    ) ->> 'ok'),
  'true',
  'an administrator can approve and bind a claimed device'
);
reset role;
select is(
  (select device_class || ':' || activation_state || ':' || origin_enabled::text || ':' || bound_profile_id::text
   from public.kiosk_devices where auth_user_id = '2e000000-0000-4000-8000-000000000011'),
  'admin_android:active:true:3e000000-0000-4000-8000-000000000001',
  'approval binds the administrator profile and enables administrator Android origin'
);
select pg_temp.as_user('2e000000-0000-4000-8000-000000000001');
select is(
  (select public.admin_approve_device_registration(
      (select id from public.device_registration_requests where device_auth_user_id = '2e000000-0000-4000-8000-000000000011'),
      'staff_android',
      '3e000000-0000-4000-8000-000000000002'
    ) ->> 'error'),
  'approval_conflict',
  'a contradictory second approval is refused'
);

reset role;
select pg_temp.as_user('2e000000-0000-4000-8000-000000000011');
select throws_ok(
  $$select public.request_device_registration('Reinstalled owner phone')$$,
  '42501',
  'device_registration_refused',
  'reinstall of an already approved device principal is refused'
);
select is((select public.sync_snapshot() ->> 'error'), 'device_unauthorized', 'an approved Android device still cannot retrieve the Windows snapshot');
select throws_ok($$select public.sync_push('[]'::jsonb)$$, '42501', 'device_unauthorized', 'an approved Android device still cannot push');

reset role;
select pg_temp.as_user('2e000000-0000-4000-8000-000000000002');
insert into item5_codes(name, body)
select 'person', public.request_own_device_registration('Cashier phone');
select is((select body ->> 'ok' from item5_codes where name = 'person'), 'true', 'a signed-in person can request registration for their own profile');
select is(
  (select body ->> 'intended_profile_id' from item5_codes where name = 'person'),
  '3e000000-0000-4000-8000-000000000002',
  'person-initiated registration binds the caller profile rather than a client claim'
);
select ok((select body ->> 'pairing_code' from item5_codes where name = 'person') is not null, 'person-initiated registration returns a pairing code once');
select throws_ok(
  $$select public.claim_device_registration((select body ->> 'pairing_code' from item5_codes where name = 'person'))$$,
  '42501',
  'device_registration_refused',
  'a person principal cannot claim a device pairing code'
);

reset role;
select pg_temp.as_user('2e000000-0000-4000-8000-000000000012');
select is(
  (select public.claim_device_registration('not-a-real-pairing-code') ->> 'error'),
  'pairing_invalid',
  'an unknown pairing code is refused'
);
select is(
  (select public.claim_device_registration((select body ->> 'pairing_code' from item5_codes where name = 'person')) ->> 'ok'),
  'true',
  'the intended device principal can claim a person-initiated pairing code'
);

reset role;
select pg_temp.as_user('2e000000-0000-4000-8000-000000000013');
select is(
  (select public.claim_device_registration((select body ->> 'pairing_code' from item5_codes where name = 'person')) ->> 'error'),
  'pairing_already_claimed',
  'a consumed pairing code cannot be replayed by another device'
);

reset role;
select pg_temp.as_user('2e000000-0000-4000-8000-000000000001');
select is(
  (select public.admin_approve_device_registration(
      (select (body ->> 'request_id')::uuid from item5_codes where name = 'person'),
      'admin_android',
      '3e000000-0000-4000-8000-000000000001'
    ) ->> 'error'),
  'binding_mismatch',
  'approval cannot rebind a person-initiated request to another person or class'
);
select is(
  (select public.admin_approve_device_registration(
      (select (body ->> 'request_id')::uuid from item5_codes where name = 'person'),
      'staff_android',
      '3e000000-0000-4000-8000-000000000002'
    ) ->> 'ok'),
  'true',
  'approval keeps the person-initiated staff binding'
);

reset role;
select pg_temp.as_user('2e000000-0000-4000-8000-000000000001');
insert into item5_codes(name, body)
select 'admin', public.admin_create_device_registration(
  '3e000000-0000-4000-8000-000000000003',
  'staff_android',
  'Second cashier phone'
);
select is((select body ->> 'ok' from item5_codes where name = 'admin'), 'true', 'an administrator can create a registration for a named staff profile');
select is(
  (select public.admin_create_device_registration(
      '3e000000-0000-4000-8000-000000000003',
      'admin_android',
      'Escalated phone'
    ) ->> 'error'),
  'binding_mismatch',
  'administrator-created registration refuses a staff profile for admin_android'
);

reset role;
select pg_temp.as_user('2e000000-0000-4000-8000-000000000002');
select throws_ok(
  $$select public.admin_create_device_registration(
      '3e000000-0000-4000-8000-000000000002',
      'admin_android',
      'Staff escalation'
    )$$,
  '42501',
  'admin_required',
  'staff cannot create an administrator device registration'
);

reset role;
select pg_temp.as_user('2e000000-0000-4000-8000-000000000014');
select is(
  (select public.claim_device_registration((select body ->> 'pairing_code' from item5_codes where name = 'admin')) ->> 'ok'),
  'true',
  'a device principal can claim an administrator-created pairing code'
);

reset role;
select pg_temp.as_user('2e000000-0000-4000-8000-000000000001');
select is(
  (select public.admin_approve_device_registration(
      (select (body ->> 'request_id')::uuid from item5_codes where name = 'admin'),
      'staff_android',
      '3e000000-0000-4000-8000-000000000003'
    ) ->> 'ok'),
  'true',
  'administrator-created registration activates the named staff binding'
);
select is(
  (select count(*) from public.kiosk_devices
   where bound_profile_id in ('3e000000-0000-4000-8000-000000000002', '3e000000-0000-4000-8000-000000000003')
     and activation_state = 'active'),
  2::bigint,
  'multiple approved devices remain allowed without a fixed device limit'
);

select pg_temp.as_user('2e000000-0000-4000-8000-000000000016');
select is(
  (select public.request_device_registration('Unapproved phone') ->> 'ok'),
  'true',
  'another device principal can still request registration'
);

reset role;
select pg_temp.as_user('2e000000-0000-4000-8000-000000000001');
select is(
  (select public.admin_approve_device_registration(
      (select id from public.device_registration_requests where device_auth_user_id = '2e000000-0000-4000-8000-000000000016' and status = 'pending'),
      'staff_android',
      '3e000000-0000-4000-8000-000000000001'
    ) ->> 'error'),
  'binding_mismatch',
  'device-initiated approval refuses an administrator profile for staff_android'
);
select is(
  (select public.admin_disable_device((select id from public.kiosk_devices where auth_user_id = '2e000000-0000-4000-8000-000000000012')) ->> 'ok'),
  'true',
  'an administrator can disable an approved Android device'
);
reset role;
select is(
  (select activation_state || ':' || origin_enabled::text from public.kiosk_devices where auth_user_id = '2e000000-0000-4000-8000-000000000012'),
  'disabled:false',
  'disablement keeps origin disabled'
);
select pg_temp.as_user('2e000000-0000-4000-8000-000000000001');

insert into item5_codes(name, body)
select 'replace', public.admin_replace_device(
  (select id from public.kiosk_devices where auth_user_id = '2e000000-0000-4000-8000-000000000014'),
  'Replacement cashier phone'
);
select is((select body ->> 'ok' from item5_codes where name = 'replace'), 'true', 'replacement revokes the old Android device and opens a new pending request');
reset role;
select is(
  (select revoked_at is not null and activation_state = 'disabled' and origin_enabled = false
   from public.kiosk_devices where auth_user_id = '2e000000-0000-4000-8000-000000000014'),
  true,
  'the replaced device is revoked, disabled, and origin-disabled'
);
select pg_temp.as_user('2e000000-0000-4000-8000-000000000001');

select is(
  (select public.admin_list_devices() @> jsonb_build_array(jsonb_build_object('device_class', 'windows_kiosk', 'origin_enabled', true))),
  true,
  'the administrator device list still includes the Windows kiosk origin rights'
);
select ok(
  (select count(*) from public.device_lifecycle_audit) >= 6,
  'registration, approval, disablement, revocation, and replacement write lifecycle audit rows'
);
select is(
  (select count(*) from public.device_lifecycle_audit where details ? 'pairing_code'),
  0::bigint,
  'lifecycle audit does not store pairing codes'
);

reset role;
select pg_temp.as_user('2e000000-0000-4000-8000-000000000015');
select is(
  (select public.sync_snapshot() ->> 'device_id'),
  '5e000000-0000-4000-8000-000000000015',
  'the existing Windows kiosk snapshot remains available'
);

reset role;
select pg_temp.as_user('2e000000-0000-4000-8000-000000000002');
select is(
  (select count(*) from public.kiosk_devices),
  0::bigint,
  'staff cannot read device rows'
);
select throws_ok(
  $$select public.admin_list_devices()$$,
  '42501',
  'admin_required',
  'staff cannot list administrator devices'
);

reset role;
grant select, insert, update on public.kiosk_devices to authenticated;
create policy item5_trigger_auth_select on public.kiosk_devices for select to authenticated using (true);
create policy item5_trigger_auth_update on public.kiosk_devices for update to authenticated using (true) with check (true);
select pg_temp.as_user('2e000000-0000-4000-8000-000000000011');
select throws_ok(
  $$update public.kiosk_devices set bound_profile_id = '3e000000-0000-4000-8000-000000000002' where auth_user_id = '2e000000-0000-4000-8000-000000000011'$$,
  '42501',
  'device_privilege_locked',
  'the privilege trigger refuses an authenticated binding change'
);
select throws_ok(
  $$update public.kiosk_devices set activation_state = 'disabled', origin_enabled = false where auth_user_id = '2e000000-0000-4000-8000-000000000011'$$,
  '42501',
  'device_privilege_locked',
  'the privilege trigger refuses a client activation and origin change'
);

reset role;
select is(
  (select schema_version from public.app_compatibility where id = 1),
  1,
  'schema_version remains 1'
);

select * from finish();
rollback;
