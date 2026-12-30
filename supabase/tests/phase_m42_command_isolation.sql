begin;

select no_plan();

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
) values
  ('00000000-0000-4000-8000-000000000000', '2e000000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'm42-admin@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2e000000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'm42-kiosk-a@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2e000000-0000-4000-8000-000000000004', 'authenticated', 'authenticated', 'm42-kiosk-b@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2e000000-0000-4000-8000-000000000005', 'authenticated', 'authenticated', 'm42-pending@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '');

insert into public.profiles (id, auth_user_id, role, display_name) values
  ('3e000000-0000-4000-8000-000000000001', '2e000000-0000-4000-8000-000000000001', 'admin', 'M4.2 owner');
insert into public.employees (id, profile_id) values
  ('4e000000-0000-4000-8000-000000000001', '3e000000-0000-4000-8000-000000000001');

insert into public.kiosk_devices (id, auth_user_id, label, device_class, activation_state, origin_enabled) values
  ('5e000000-0000-4000-8000-000000000003', '2e000000-0000-4000-8000-000000000003', 'M4.2 kiosk A', 'windows_kiosk', 'active', true),
  ('5e000000-0000-4000-8000-000000000004', '2e000000-0000-4000-8000-000000000004', 'M4.2 kiosk B', 'windows_kiosk', 'active', true);
insert into public.kiosk_devices (id, auth_user_id, label) values
  ('5e000000-0000-4000-8000-000000000005', '2e000000-0000-4000-8000-000000000005', 'M4.2 pending device');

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

select app_private.enqueue_command(
  'price_change',
  jsonb_build_object('product_id', '6e000000-0000-4000-8000-000000000001', 'new_centavos', 1800),
  1,
  2
);
select app_private.enqueue_command(
  'device_revoked',
  jsonb_build_object('device_id', '5e000000-0000-4000-8000-000000000003', 'generation', 1),
  null
);

create temporary table m42_ids as
select
  (select id from public.sync_commands where command_type = 'price_change' and payload->>'new_centavos' = '1800') as price_id,
  (select cursor from public.sync_commands where command_type = 'price_change' and payload->>'new_centavos' = '1800') as price_cursor,
  (select id from public.sync_commands where command_type = 'device_revoked' and payload->>'device_id' = '5e000000-0000-4000-8000-000000000003') as revoke_id,
  (select cursor from public.sync_commands where command_type = 'device_revoked' and payload->>'device_id' = '5e000000-0000-4000-8000-000000000003') as revoke_cursor;
grant select on m42_ids to authenticated;

select pg_temp.as_user('2e000000-0000-4000-8000-000000000003');
select ok(
  (select exists (
    select 1 from jsonb_array_elements(public.sync_pull(0)->'commands') command
    where command->>'id' = (select price_id::text from m42_ids)
  )),
  'kiosk A receives the broadcast price command'
);
select is(
  (select public.sync_ack(array[(select price_id from m42_ids)]) ->> 'ok'),
  'true',
  'kiosk A can acknowledge the broadcast command it received'
);

reset role;
select pg_temp.as_user('2e000000-0000-4000-8000-000000000004');
select ok(
  (select exists (
    select 1 from jsonb_array_elements(public.sync_pull(0)->'commands') command
    where command->>'id' = (select price_id::text from m42_ids)
  )),
  'kiosk B still receives the broadcast command after kiosk A acknowledged it'
);
select ok(
  (select exists (
    select 1 from jsonb_array_elements(public.sync_pull((select price_cursor - 1 from m42_ids))->'commands') command
    where command->>'id' = (select price_id::text from m42_ids)
  )),
  'kiosk B can catch up from an older cursor and still see the missed command'
);
select ok(
  (select exists (
    select 1 from jsonb_array_elements(public.sync_pull(0)->'commands') command
    where command->>'id' = (select revoke_id::text from m42_ids)
  )),
  'kiosk B still receives another device revocation so it can ignore and advance'
);
select is(
  (select public.sync_ack(array[(select revoke_id from m42_ids)]) ->> 'ok'),
  'true',
  'kiosk B can acknowledge a valid unrelated revocation after receiving it'
);

reset role;
select is(
  (select count(*)::integer from public.sync_command_receipts where command_id = (select price_id from m42_ids) and device_id = '5e000000-0000-4000-8000-000000000003'),
  1,
  'kiosk A receipt is stored for the broadcast command'
);
select is(
  (select count(*)::integer from public.sync_command_receipts where command_id = (select price_id from m42_ids) and device_id = '5e000000-0000-4000-8000-000000000004'),
  0,
  'kiosk A acknowledgement does not create a receipt for kiosk B'
);

insert into public.sync_commands (id, cursor, command_type, payload, payload_version, audience_device_id)
values (
  '8e000000-0000-4000-8000-000000000001',
  (select next_cursor from public.sync_command_counter),
  'price_change',
  '{"product_id":"6e000000-0000-4000-8000-000000000001","new_centavos":1900}'::jsonb,
  2,
  '5e000000-0000-4000-8000-000000000003'
);
update public.sync_command_counter set next_cursor = next_cursor + 1 where id = 1;

select pg_temp.as_user('2e000000-0000-4000-8000-000000000004');
select throws_ok(
  $$select public.sync_ack(array['8e000000-0000-4000-8000-000000000001']::uuid[])$$,
  '42501',
  'command_ineligible',
  'kiosk B cannot acknowledge a command targeted at kiosk A'
);
select throws_ok(
  $$select public.sync_ack(array['8e000000-0000-4000-8000-000000000099']::uuid[])$$,
  '42501',
  'command_ineligible',
  'an acknowledgement of a missing command is refused'
);

reset role;
select is(
  (select count(*)::integer from public.sync_command_receipts where command_id = '8e000000-0000-4000-8000-000000000001'),
  0,
  'an ineligible acknowledgement writes no receipt'
);

select pg_temp.as_user('2e000000-0000-4000-8000-000000000003');
select is(
  (select public.sync_ack(array['8e000000-0000-4000-8000-000000000001']::uuid[]) ->> 'ok'),
  'true',
  'the targeted kiosk can acknowledge its own command'
);

reset role;
select pg_temp.as_user('2e000000-0000-4000-8000-000000000005');
select throws_ok(
  $$select public.sync_ack(array[(select price_id from m42_ids)])$$,
  '42501',
  'device_unauthorized',
  'an unclassified pending device cannot acknowledge commands'
);

reset role;
select pg_temp.as_user('2e000000-0000-4000-8000-000000000001');
select throws_ok(
  $$select public.sync_pull(0)$$,
  '42501',
  'device_unauthorized',
  'a hosted administrator cannot pull the kiosk command stream'
);

reset role;
select is(
  (select max(cursor) from public.sync_commands),
  (select cursor from public.sync_commands where id = '8e000000-0000-4000-8000-000000000001'),
  'the global command cursor remains contiguous after isolation changes'
);

select * from finish();
rollback;
