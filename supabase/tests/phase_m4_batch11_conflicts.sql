begin;

select no_plan();

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
) values
  ('00000000-0000-4000-8000-000000000000', '2f100000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'b11-con-admin@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2f100000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'b11-con-staff@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2f100000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'b11-con-kiosk-a@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2f100000-0000-4000-8000-000000000004', 'authenticated', 'authenticated', 'b11-con-kiosk-b@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '');

insert into public.profiles (id, auth_user_id, role, display_name) values
  ('3f100000-0000-4000-8000-000000000001', '2f100000-0000-4000-8000-000000000001', 'admin', 'Batch 1.1 conflict owner'),
  ('3f100000-0000-4000-8000-000000000002', '2f100000-0000-4000-8000-000000000002', 'staff', 'Batch 1.1 conflict cashier');
insert into public.employees (id, profile_id) values
  ('4f100000-0000-4000-8000-000000000001', '3f100000-0000-4000-8000-000000000001'),
  ('4f100000-0000-4000-8000-000000000002', '3f100000-0000-4000-8000-000000000002');
insert into public.kiosk_devices (id, auth_user_id, label, device_class, activation_state, origin_enabled) values
  ('5f100000-0000-4000-8000-000000000003', '2f100000-0000-4000-8000-000000000003', 'Batch 1.1 conflict kiosk A', 'windows_kiosk', 'active', true),
  ('5f100000-0000-4000-8000-000000000004', '2f100000-0000-4000-8000-000000000004', 'Batch 1.1 conflict kiosk B', 'windows_kiosk', 'active', true);

select set_config('app.stock_write', 'on', true);
insert into public.products (id, sku, status, name, source_label, base_unit, location_id, record_version)
values ('6f100000-0000-4000-8000-000000000001', 'SYL-00794', 'active', 'Batch 1.1 conflict crackers', 'Batch 1.1 conflict crackers', 'piece', '10000000-0000-4000-8000-000000000001', 1);
insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision)
values ('6f100000-0000-4000-8000-000000000001', 5, true, 1);
insert into public.stock_batches (id, product_id, quantity)
values ('7f100000-0000-4000-8000-000000000001', '6f100000-0000-4000-8000-000000000001', 5);
select set_config('app.stock_write', 'off', true);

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

create function pg_temp.push_damage(p_event uuid, p_seq bigint, p_qty bigint, p_note text) returns jsonb language plpgsql as $$
begin
  return public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', p_event,
    'generation', 1,
    'device_seq', p_seq,
    'payload_version', 1,
    'schema_version', 1,
    'created_at', '2026-12-21T00:00:00Z',
    'type', 'stock_damage',
    'actor_profile_id', '3f100000-0000-4000-8000-000000000002',
    'payload', jsonb_build_object('product_id', '6f100000-0000-4000-8000-000000000001', 'quantity', p_qty, 'note', p_note)
  )));
end $$;
grant execute on function pg_temp.push_damage(uuid, bigint, bigint, text) to authenticated;

select pg_temp.as_user('2f100000-0000-4000-8000-000000000003');
select is((select pg_temp.push_damage('8f100000-0000-4000-8000-000000000001', 1, 5, 'first removal') -> 'results' -> 0 ->> 'status'), 'applied', 'the first removal applies');

reset role;
select pg_temp.as_user('2f100000-0000-4000-8000-000000000004');
select is((select pg_temp.push_damage('8f100000-0000-4000-8000-000000000002', 1, 5, 'oversell') -> 'results' -> 0 ->> 'reason'), 'batch_cannot_absorb', 'the oversell is rejected and retained');

reset role;
create temporary table b11_conflict as
select id as conflict_id from public.stock_conflicts where event_id = '8f100000-0000-4000-8000-000000000002';
grant select on b11_conflict to authenticated;
select is((select original_reason from public.stock_conflicts where event_id = '8f100000-0000-4000-8000-000000000002'), 'batch_cannot_absorb', 'the original oversell reason is stored');
select is((select original_quantity from public.stock_conflicts where event_id = '8f100000-0000-4000-8000-000000000002'), 5::bigint, 'the original oversell quantity is stored');

select pg_temp.as_user('2f100000-0000-4000-8000-000000000001');
select is(
  (select public.admin_resolve_stock_conflict((select conflict_id from b11_conflict), 'Looks fine') ->> 'error'),
  'unsupported_resolution',
  'a reason alone cannot resolve an unapplied rejected stock operation'
);

reset role;
select is((select status from public.stock_conflicts where id = (select conflict_id from b11_conflict)), 'open', 'the premature resolution leaves the conflict open');

select pg_temp.as_user('2f100000-0000-4000-8000-000000000003');
select is(
  (select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '8f100000-0000-4000-8000-000000000003',
    'generation', 1, 'device_seq', 2, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-21T00:00:00Z',
    'type', 'stock_receipt', 'actor_profile_id', '3f100000-0000-4000-8000-000000000002',
    'payload', jsonb_build_object('product_id', '6f100000-0000-4000-8000-000000000001', 'quantity', 5, 'note', 'restock')
  ))) -> 'results' -> 0 ->> 'status'),
  'applied',
  'stock can be restored after the oversell rejection'
);

reset role;
select pg_temp.as_user('2f100000-0000-4000-8000-000000000004');
select is((select pg_temp.push_damage('8f100000-0000-4000-8000-000000000002', 1, 5, 'oversell') -> 'results' -> 0 ->> 'reason'), 'batch_cannot_absorb', 'the unchanged oversell retry stays rejected after restock');
select is((select pg_temp.push_damage('8f100000-0000-4000-8000-000000000002', 1, 0, 'invalid later retry') -> 'results' -> 0 ->> 'reason'), 'bad_quantity', 'a later correction can fail for a different reason');
select is((select pg_temp.push_damage('8f100000-0000-4000-8000-000000000002', 1, 0, 'second invalid later retry') -> 'results' -> 0 ->> 'reason'), 'bad_quantity', 'a repeated failed correction stays rejected');

reset role;
select is((select original_reason from public.stock_conflicts where event_id = '8f100000-0000-4000-8000-000000000002'), 'batch_cannot_absorb', 'a later rejection does not erase the original oversell reason');
select is((select reason from public.stock_conflicts where event_id = '8f100000-0000-4000-8000-000000000002'), 'batch_cannot_absorb', 'the stored conflict reason stays the original oversell evidence');

select pg_temp.as_user('2f100000-0000-4000-8000-000000000004');
select is((select pg_temp.push_damage('8f100000-0000-4000-8000-000000000002', 1, 5, 'oversell') -> 'results' -> 0 ->> 'reason'), 'batch_cannot_absorb', 'the original oversell authorization requirement survives the later rejection');

reset role;
select is((select quantity from public.stock_balances where product_id = '6f100000-0000-4000-8000-000000000001'), 5::bigint, 'the unauthorized original retry does not change quantity');

select pg_temp.as_user('2f100000-0000-4000-8000-000000000001');
select is((select public.admin_authorize_stock_retry('5f100000-0000-4000-8000-000000000004', 1, 1, 'Authorize the original oversell retry') ->> 'ok'), 'true', 'an administrator can still authorize the original retry');

reset role;
select pg_temp.as_user('2f100000-0000-4000-8000-000000000004');
select is((select pg_temp.push_damage('8f100000-0000-4000-8000-000000000002', 1, 5, 'oversell') -> 'results' -> 0 ->> 'status'), 'applied', 'the authorized original retry applies once');

reset role;
select is((select quantity from public.stock_balances where product_id = '6f100000-0000-4000-8000-000000000001'), 0::bigint, 'the authorized retry changes quantity once');
select is((select status from public.stock_conflicts where id = (select conflict_id from b11_conflict)), 'resolved', 'the successful apply resolves the conflict');

select pg_temp.as_user('2f100000-0000-4000-8000-000000000001');
select is(
  (select public.admin_resolve_stock_conflict((select conflict_id from b11_conflict), 'Already done') ->> 'error'),
  'already_resolved',
  'a duplicate resolution is refused'
);

select * from finish();
rollback;
