begin;

select no_plan();

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
) values
  ('00000000-0000-4000-8000-000000000000', '2a000000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'item6s-admin@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2a000000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'item6s-staff@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2a000000-0000-4000-8000-000000000011', 'authenticated', 'authenticated', 'item6s-device-a@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2a000000-0000-4000-8000-000000000012', 'authenticated', 'authenticated', 'item6s-device-b@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2a000000-0000-4000-8000-000000000015', 'authenticated', 'authenticated', 'item6s-kiosk@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '');

insert into public.profiles (id, auth_user_id, role, display_name) values
  ('3a000000-0000-4000-8000-000000000001', '2a000000-0000-4000-8000-000000000001', 'admin', 'Item 6 safeguard owner'),
  ('3a000000-0000-4000-8000-000000000002', '2a000000-0000-4000-8000-000000000002', 'staff', 'Item 6 safeguard cashier');
insert into public.employees (id, profile_id) values
  ('4a000000-0000-4000-8000-000000000001', '3a000000-0000-4000-8000-000000000001'),
  ('4a000000-0000-4000-8000-000000000002', '3a000000-0000-4000-8000-000000000002');
insert into public.kiosk_devices (id, auth_user_id, label, device_class, activation_state, origin_enabled)
values ('5a000000-0000-4000-8000-000000000015', '2a000000-0000-4000-8000-000000000015', 'Item 6 safeguard kiosk', 'windows_kiosk', 'active', true);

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

create function pg_temp.as_user_invalid_session(p_user uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', p_user::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated', 'session_id', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')::text, true);
  execute 'set local role authenticated';
end $$;

create temporary table item6s_codes (
  name text primary key,
  body jsonb
);
grant select, insert, update on item6s_codes to authenticated;

select pg_temp.as_user('2a000000-0000-4000-8000-000000000001');
insert into item6s_codes(name, body)
select 'first', public.admin_create_device_registration('3a000000-0000-4000-8000-000000000002', 'staff_android', 'Safeguard first phone');
insert into item6s_codes(name, body)
select 'second', public.admin_create_device_registration('3a000000-0000-4000-8000-000000000002', 'staff_android', 'Safeguard second phone');

reset role;
select pg_temp.as_user('2a000000-0000-4000-8000-000000000011');
select is(
  (select public.claim_device_registration((select body ->> 'pairing_code' from item6s_codes where name = 'first')) ->> 'ok'),
  'true',
  'a device can claim a current pairing code'
);
select is(
  (select public.claim_device_registration((select body ->> 'pairing_code' from item6s_codes where name = 'first')) ->> 'duplicate'),
  'true',
  'the same device can retry the original pairing code'
);
select is(
  (select public.claim_device_registration('UNRELATED-INVALID-CODE') ->> 'error'),
  'pairing_invalid',
  'an unrelated invalid pairing code does not return duplicate success'
);

reset role;
select is(
  (select pairing_code_hash is not null from public.device_registration_requests where id = (select (body ->> 'request_id')::uuid from item6s_codes where name = 'first')),
  true,
  'the claimed registration keeps the pairing hash so a later retry can be matched'
);

select pg_temp.as_user('2a000000-0000-4000-8000-000000000012');
select is(
  (select public.claim_device_registration((select body ->> 'pairing_code' from item6s_codes where name = 'first')) ->> 'error'),
  'pairing_already_claimed',
  'another device cannot claim the already claimed pairing code'
);

reset role;
select pg_temp.as_user('2a000000-0000-4000-8000-000000000001');
select is(
  (select public.admin_cancel_device_registration((select (body ->> 'request_id')::uuid from item6s_codes where name = 'second')) ->> 'ok'),
  'true',
  'an unused registration can still be cancelled'
);
reset role;
select pg_temp.as_user('2a000000-0000-4000-8000-000000000011');
select is(
  (select public.claim_device_registration((select body ->> 'pairing_code' from item6s_codes where name = 'second')) ->> 'error'),
  'pairing_invalid',
  'a cancelled pairing code does not return duplicate success for a pending claim'
);

reset role;
select pg_temp.as_user('2a000000-0000-4000-8000-000000000015');
select is((select public.sync_snapshot() ->> 'device_id'), '5a000000-0000-4000-8000-000000000015', 'a current Windows kiosk session can retrieve the snapshot');

reset role;
select pg_temp.as_user_without_session('2a000000-0000-4000-8000-000000000015');
select is((select public.sync_snapshot() ->> 'error'), 'device_unauthorized', 'a Windows kiosk snapshot without a session identifier is refused');
select ok((select public.sync_snapshot() -> 'costs') is null, 'a missing-session snapshot refusal includes no costs');

reset role;
select pg_temp.as_user_invalid_session('2a000000-0000-4000-8000-000000000015');
select is((select public.sync_snapshot() ->> 'error'), 'device_unauthorized', 'a Windows kiosk snapshot with an unknown session identifier is refused');

reset role;
create temporary table item6s_stale (sid uuid);
insert into item6s_stale(sid) select pg_temp.ensure_session('2a000000-0000-4000-8000-000000000015');
delete from auth.sessions where id = (select sid from item6s_stale);
select pg_temp.as_user('2a000000-0000-4000-8000-000000000015', (select sid from item6s_stale));
select is((select public.sync_snapshot() ->> 'error'), 'device_unauthorized', 'a Windows kiosk snapshot whose session row is gone is refused');

reset role;
select is((select count(*) from public.device_lifecycle_audit where details ? 'pairing_code'), 0::bigint, 'lifecycle audit still omits pairing codes');
select is((select schema_version from public.app_compatibility where id = 1), 1, 'schema_version remains 1');

select * from finish();
rollback;
