begin;

select no_plan();

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
) values
  ('00000000-0000-4000-8000-000000000000', '2d000000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'b11-cmd-admin@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2d000000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'b11-cmd-kiosk-a@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2d000000-0000-4000-8000-000000000004', 'authenticated', 'authenticated', 'b11-cmd-kiosk-b@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '');

insert into public.profiles (id, auth_user_id, role, display_name) values
  ('3d000000-0000-4000-8000-000000000001', '2d000000-0000-4000-8000-000000000001', 'admin', 'Batch 1.1 command owner');
insert into public.employees (id, profile_id) values
  ('4d000000-0000-4000-8000-000000000001', '3d000000-0000-4000-8000-000000000001');
insert into public.kiosk_devices (id, auth_user_id, label, device_class, activation_state, origin_enabled) values
  ('5d000000-0000-4000-8000-000000000003', '2d000000-0000-4000-8000-000000000003', 'Batch 1.1 command kiosk A', 'windows_kiosk', 'active', true),
  ('5d000000-0000-4000-8000-000000000004', '2d000000-0000-4000-8000-000000000004', 'Batch 1.1 command kiosk B', 'windows_kiosk', 'active', true);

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

insert into public.sync_commands (id, cursor, command_type, payload, payload_version, audience_device_id)
values (
  '8d000000-0000-4000-8000-000000000001',
  (select next_cursor from public.sync_command_counter),
  'price_change',
  '{"product_id":"6d000000-0000-4000-8000-000000000001","new_centavos":1900}'::jsonb,
  2,
  '5d000000-0000-4000-8000-000000000003'
);
update public.sync_command_counter set next_cursor = next_cursor + 1 where id = 1;
select app_private.enqueue_command(
  'device_revoked',
  jsonb_build_object('device_id', '5d000000-0000-4000-8000-000000000003', 'generation', 1),
  null
);
select app_private.enqueue_command(
  'price_change',
  jsonb_build_object('product_id', '6d000000-0000-4000-8000-000000000001', 'new_centavos', 2100),
  1,
  2
);

create temporary table b11_cmd as
select
  (select cursor from public.sync_commands where id = '8d000000-0000-4000-8000-000000000001') as targeted_cursor,
  (select id from public.sync_commands where command_type = 'device_revoked' and payload->>'device_id' = '5d000000-0000-4000-8000-000000000003') as revoke_id,
  (select id from public.sync_commands where command_type = 'price_change' and payload->>'new_centavos' = '2100') as broadcast_id;
grant select on b11_cmd to authenticated;

select pg_temp.as_user('2d000000-0000-4000-8000-000000000003');
select is(
  (select command->'payload'->>'new_centavos'
   from jsonb_array_elements(public.sync_pull(0)->'commands') command
   where command->>'id' = '8d000000-0000-4000-8000-000000000001'),
  '1900',
  'the targeted kiosk receives the business payload'
);
select is(
  (select command->>'eligible'
   from jsonb_array_elements(public.sync_pull(0)->'commands') command
   where command->>'id' = '8d000000-0000-4000-8000-000000000001'),
  'true',
  'the targeted kiosk sees the command as eligible'
);

reset role;
select pg_temp.as_user('2d000000-0000-4000-8000-000000000004');
select ok(
  (select exists (
    select 1 from jsonb_array_elements(public.sync_pull(0)->'commands') command
    where command->>'id' = '8d000000-0000-4000-8000-000000000001'
  )),
  'the unrelated kiosk still sees the targeted cursor so the stream has no hole'
);
select is(
  (select command->'payload'
   from jsonb_array_elements(public.sync_pull(0)->'commands') command
   where command->>'id' = '8d000000-0000-4000-8000-000000000001'),
  '{}'::jsonb,
  'the unrelated kiosk does not receive the targeted business payload'
);
select is(
  (select command->>'eligible'
   from jsonb_array_elements(public.sync_pull(0)->'commands') command
   where command->>'id' = '8d000000-0000-4000-8000-000000000001'),
  'false',
  'the unrelated kiosk sees the targeted command as ineligible'
);
select is(
  (select command->>'audience_device_id'
   from jsonb_array_elements(public.sync_pull(0)->'commands') command
   where command->>'id' = '8d000000-0000-4000-8000-000000000001'),
  '5d000000-0000-4000-8000-000000000003',
  'pull exposes the targeted audience without the business payload'
);
select ok(
  (select exists (
    select 1 from jsonb_array_elements(public.sync_pull(0)->'commands') command
    where command->>'id' = (select revoke_id::text from b11_cmd)
      and command->'payload'->>'device_id' = '5d000000-0000-4000-8000-000000000003'
  )),
  'an unrelated revocation still delivers the D13 identity payload'
);
select ok(
  (select exists (
    select 1 from jsonb_array_elements(public.sync_pull((select targeted_cursor from b11_cmd))->'commands') command
    where command->>'id' = (select broadcast_id::text from b11_cmd)
  )),
  'a later broadcast command remains visible after the targeted cursor'
);
select throws_ok(
  $$select public.sync_ack(array['8d000000-0000-4000-8000-000000000001']::uuid[])$$,
  '42501',
  'command_ineligible',
  'the unrelated kiosk cannot acknowledge the targeted command'
);

reset role;
select is(
  (select count(*)::integer from public.sync_command_receipts where command_id = '8d000000-0000-4000-8000-000000000001'),
  0,
  'the refused acknowledgement writes no receipt'
);

select is(
  (select max(cursor) from public.sync_commands),
  (select cursor from public.sync_commands where id = (select broadcast_id from b11_cmd)),
  'the global command cursor remains contiguous after targeted delivery'
);

select * from finish();
rollback;
