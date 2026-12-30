begin;

select no_plan();

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
) values
  ('00000000-0000-4000-8000-000000000000', '2b210000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'b21-admin@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2b210000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'b21-staff@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2b210000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'b21-kiosk-a@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2b210000-0000-4000-8000-000000000004', 'authenticated', 'authenticated', 'b21-kiosk-b@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '');

insert into public.profiles (id, auth_user_id, role, display_name) values
  ('3b210000-0000-4000-8000-000000000001', '2b210000-0000-4000-8000-000000000001', 'admin', 'Batch 2.1 owner'),
  ('3b210000-0000-4000-8000-000000000002', '2b210000-0000-4000-8000-000000000002', 'staff', 'Batch 2.1 cashier');
insert into public.employees (id, profile_id) values
  ('4b210000-0000-4000-8000-000000000001', '3b210000-0000-4000-8000-000000000001'),
  ('4b210000-0000-4000-8000-000000000002', '3b210000-0000-4000-8000-000000000002');
insert into public.kiosk_devices (id, auth_user_id, label, device_class, activation_state, origin_enabled, last_applied_seq) values
  ('5b210000-0000-4000-8000-000000000003', '2b210000-0000-4000-8000-000000000003', 'Batch 2.1 kiosk A', 'windows_kiosk', 'active', true, 0),
  ('5b210000-0000-4000-8000-000000000004', '2b210000-0000-4000-8000-000000000004', 'Batch 2.1 kiosk B', 'windows_kiosk', 'active', true, 0);

insert into public.closing_days (business_date, day_status, sync_status, checklist, record_version)
values
  ('2026-12-21', 'closed', 'synced', '{}'::jsonb, 2),
  ('2026-12-20', 'closed', 'synced', '{}'::jsonb, 1);

select set_config('app.stock_write', 'on', true);
insert into public.products (id, sku, status, name, source_label, base_unit, location_id, record_version)
values ('6b210000-0000-4000-8000-000000000001', 'SYL-00841', 'active', 'Batch 2.1 crackers', 'Batch 2.1 crackers', 'piece', '10000000-0000-4000-8000-000000000001', 1);
insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision)
values ('6b210000-0000-4000-8000-000000000001', 4, true, 1);
insert into public.stock_batches (id, product_id, quantity)
values ('7b210000-0000-4000-8000-000000000001', '6b210000-0000-4000-8000-000000000001', 4);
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

create function pg_temp.declaration(
  p_seq bigint,
  p_applied bigint default 0,
  p_date date default '2026-12-21',
  p_attempt bigint default 2,
  p_generation integer default 1
) returns jsonb language sql as $$
  select jsonb_build_object(
    'generation', p_generation,
    'declaration_seq', p_seq,
    'business_date', p_date,
    'close_attempt', p_attempt,
    'last_applied_seq', p_applied,
    'last_acked_seq', p_applied,
    'pending_count', 0,
    'rejected_count', 0,
    'held_count', 0,
    'conflict_count', 0
  );
$$;
grant execute on function pg_temp.declaration(bigint, bigint, date, bigint, integer) to authenticated;

select pg_temp.as_user('2b210000-0000-4000-8000-000000000003');
select is((select public.sync_declare_queue(pg_temp.declaration(1)) ->> 'ok'), 'true', 'the first kiosk can declare the closed day');
reset role;
select pg_temp.as_user('2b210000-0000-4000-8000-000000000004');
select is((select public.sync_declare_queue(pg_temp.declaration(1)) ->> 'ok'), 'true', 'the second kiosk can declare the closed day');
reset role;
select pg_temp.as_user('2b210000-0000-4000-8000-000000000001');
select is((select public.sync_business_status('2026-12-21') ->> 'business_synced'), 'true', 'valid current declarations confirm the closed day');
reset role;
select is((select count(*)::integer from public.business_sync_confirmations where business_date = '2026-12-21' and superseded_at is null), 1, 'the closed day stores one current confirmation');

select pg_temp.as_user('2b210000-0000-4000-8000-000000000003');
select is(
  (select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '8b210000-0000-4000-8000-000000000001',
    'generation', 1, 'device_seq', 1, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-21T16:30:00Z',
    'type', 'stock_receipt', 'actor_profile_id', '3b210000-0000-4000-8000-000000000002',
    'payload', jsonb_build_object('product_id', '6b210000-0000-4000-8000-000000000001', 'quantity', 1, 'note', 'late receipt without status read')
  ))) -> 'results' -> 0 ->> 'status'),
  'applied',
  'a valid late receipt applies after the day is closed'
);
reset role;
select is((select day_status from public.closing_days where business_date = '2026-12-21'), 'closed', 'the late receipt leaves the day closed');
select ok((select superseded_at is not null from public.business_sync_confirmations where business_date = '2026-12-21'), 'the late receipt supersedes the confirmation without a status read');
select is((select count(*)::integer from public.business_sync_confirmations where business_date = '2026-12-20'), 0, 'a late receipt on one Manila day does not create a confirmation for another day');

select pg_temp.as_user('2b210000-0000-4000-8000-000000000003');
select is((select public.sync_declare_queue(pg_temp.declaration(2, 1)) ->> 'ok'), 'true', 'the first kiosk can declare again without a status read');
reset role;
select pg_temp.as_user('2b210000-0000-4000-8000-000000000004');
select is((select public.sync_declare_queue(pg_temp.declaration(2, 0)) ->> 'ok'), 'true', 'the second kiosk can declare again without a status read');
reset role;
select is((select count(*)::integer from public.business_sync_confirmations where business_date = '2026-12-21' and superseded_at is null), 0, 'fresh declarations do not recreate a current confirmation before the status read');
select pg_temp.as_user('2b210000-0000-4000-8000-000000000001');
select is((select public.sync_business_status('2026-12-21') ->> 'business_synced'), 'true', 'the later status read reports business sync');
select is((select public.sync_business_status('2026-12-21') -> 'historical_confirmation' ->> 'superseded'), 'false', 'the new confirmation is current');
select is((select public.sync_business_status('2026-12-21') ->> 'confirmation_superseded'), 'false', 'the current confirmation is not reported superseded');
reset role;
select is((select count(*)::integer from public.business_sync_confirmations where business_date = '2026-12-21'), 2, 'reconfirmation adds a distinct history row');
select is((select count(*)::integer from public.business_sync_confirmations where business_date = '2026-12-21' and superseded_at is not null), 1, 'the previous confirmation stays superseded');
select is((select count(*)::integer from public.business_sync_confirmations where business_date = '2026-12-21' and superseded_at is null), 1, 'one distinct current confirmation exists');
select pg_temp.as_user('2b210000-0000-4000-8000-000000000001');
select is((select public.sync_business_status('2026-12-21') ->> 'business_synced'), 'true', 'a repeated status read keeps the new confirmation');
reset role;
select is((select count(*)::integer from public.business_sync_confirmations where business_date = '2026-12-21'), 2, 'repeated status reads create no duplicate confirmation');

select pg_temp.as_user('2b210000-0000-4000-8000-000000000003');
select is(
  (select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '8b210000-0000-4000-8000-000000000002',
    'generation', 1, 'device_seq', 2, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-21T16:40:00Z',
    'type', 'stock_receipt', 'actor_profile_id', '3b210000-0000-4000-8000-000000000002',
    'payload', jsonb_build_object('product_id', '6b210000-0000-4000-8000-000000000001', 'quantity', 1, 'note', 'second late receipt')
  ))) -> 'results' -> 0 ->> 'status'),
  'applied',
  'a second late receipt applies'
);
reset role;
select pg_temp.as_user('2b210000-0000-4000-8000-000000000004');
select is(
  (select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '8b210000-0000-4000-8000-000000000003',
    'generation', 1, 'device_seq', 1, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-21T16:41:00Z',
    'type', 'stock_receipt', 'actor_profile_id', '3b210000-0000-4000-8000-000000000002',
    'payload', jsonb_build_object('product_id', '6b210000-0000-4000-8000-000000000001', 'quantity', 1, 'note', 'third late receipt')
  ))) -> 'results' -> 0 ->> 'status'),
  'applied',
  'another late receipt applies before any status read'
);
reset role;
select is((select count(*)::integer from public.business_sync_confirmations where business_date = '2026-12-21' and superseded_at is null), 0, 'multiple late receipts supersede the current confirmation without a status read');
select pg_temp.as_user('2b210000-0000-4000-8000-000000000003');
select is((select public.sync_declare_queue(pg_temp.declaration(3, 2)) ->> 'ok'), 'true', 'the first kiosk can declare after multiple late receipts');
reset role;
select pg_temp.as_user('2b210000-0000-4000-8000-000000000004');
select is((select public.sync_declare_queue(pg_temp.declaration(3, 1)) ->> 'ok'), 'true', 'the second kiosk can declare after multiple late receipts');
reset role;
select pg_temp.as_user('2b210000-0000-4000-8000-000000000001');
select is((select public.sync_business_status('2026-12-21') ->> 'business_synced'), 'true', 'a second reconfirmation cycle can be established');
reset role;
select is((select count(*)::integer from public.business_sync_confirmations where business_date = '2026-12-21'), 3, 'the second cycle keeps every confirmation identity');

update public.kiosk_devices set generation = 2, last_applied_seq = 0 where id = '5b210000-0000-4000-8000-000000000003';
select is((select count(*)::integer from public.business_sync_confirmations where business_date = '2026-12-21' and superseded_at is null), 0, 'generation replacement supersedes the confirmation without a status read');
update public.kiosk_devices set generation = 1, last_applied_seq = 2 where id = '5b210000-0000-4000-8000-000000000003';
select pg_temp.as_user('2b210000-0000-4000-8000-000000000003');
select is((select public.sync_declare_queue(pg_temp.declaration(4, 2)) ->> 'ok'), 'true', 'the first kiosk can declare again after generation replacement is reversed in this test');
reset role;
select pg_temp.as_user('2b210000-0000-4000-8000-000000000004');
select is((select public.sync_declare_queue(pg_temp.declaration(4, 1)) ->> 'ok'), 'true', 'the second kiosk can declare again after generation replacement');
reset role;
select pg_temp.as_user('2b210000-0000-4000-8000-000000000001');
select is((select public.sync_business_status('2026-12-21') ->> 'business_synced'), 'true', 'the day can be reconfirmed after the generation replacement check');
reset role;

insert into public.stock_conflicts (
  event_id, device_id, generation, device_seq, payload_hash, product_id, reason, status
) values (
  '8b210000-0000-4000-8000-000000000099',
  '5b210000-0000-4000-8000-000000000003',
  1, 9, 'held-hash', '6b210000-0000-4000-8000-000000000001', 'oversell', 'open'
);
select is((select count(*)::integer from public.business_sync_confirmations where business_date = '2026-12-21' and superseded_at is null), 0, 'a held conflict supersedes the confirmation without a status read');
update public.stock_conflicts set status = 'resolved', resolved_at = now() where event_id = '8b210000-0000-4000-8000-000000000099';
select pg_temp.as_user('2b210000-0000-4000-8000-000000000003');
select is((select public.sync_declare_queue(pg_temp.declaration(5, 2)) ->> 'ok'), 'true', 'the first kiosk can declare after the held conflict is resolved');
reset role;
select pg_temp.as_user('2b210000-0000-4000-8000-000000000004');
select is((select public.sync_declare_queue(pg_temp.declaration(5, 1)) ->> 'ok'), 'true', 'the second kiosk can declare after the held conflict is resolved');
reset role;
select pg_temp.as_user('2b210000-0000-4000-8000-000000000001');
select is((select public.sync_business_status('2026-12-21') ->> 'business_synced'), 'true', 'the day can be reconfirmed after the held conflict is resolved');
reset role;

select pg_temp.as_user('2b210000-0000-4000-8000-000000000003');
select is(
  (select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '8b210000-0000-4000-8000-000000000004',
    'generation', 1, 'device_seq', 3, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-21T16:50:00Z',
    'type', 'stock_damage', 'actor_profile_id', '3b210000-0000-4000-8000-000000000002',
    'payload', jsonb_build_object('product_id', '6b210000-0000-4000-8000-000000000001', 'quantity', 99, 'note', 'late oversell')
  ))) -> 'results' -> 0 ->> 'status'),
  'rejected',
  'a late oversell stays rejected'
);
reset role;
select ok((select bool_and(superseded_at is not null) from public.business_sync_confirmations where business_date = '2026-12-21'), 'a rejected late transaction supersedes the confirmation without a status read');

select pg_temp.as_user('2b210000-0000-4000-8000-000000000001');
select is((select public.sync_business_status('2026-12-21') ->> 'unresolved_conflicts'), 'true', 'a held conflict stays a separate fact');
reset role;

update public.kiosk_devices set generation = 2, last_applied_seq = 0 where id = '5b210000-0000-4000-8000-000000000003';
select is((select count(*)::integer from public.business_sync_confirmations where business_date = '2026-12-21' and superseded_at is null), 0, 'generation replacement supersedes the confirmation without a status read');
select pg_temp.as_user('2b210000-0000-4000-8000-000000000001');
select is((select public.sync_business_status('2026-12-21') ->> 'missing_declarations'), 'true', 'generation replacement invalidates the old declaration');
select is((select public.sync_business_status('2026-12-21') ->> 'business_synced'), 'false', 'generation replacement cannot keep business sync true');
reset role;
select ok((select count(*)::integer from public.business_sync_confirmations where business_date = '2026-12-21') >= 3, 'historical confirmation identities survive generation replacement');
select is((select count(*)::integer from public.business_sync_confirmations where business_date = '2026-12-21' and superseded_at is null), 0, 'generation replacement leaves no current confirmation');
select pg_temp.as_user('2b210000-0000-4000-8000-000000000001');
select is((select public.sync_business_status('2026-12-20') ->> 'business_date'), '2026-12-20', 'the earlier Manila day is evaluated separately');
select is((select public.sync_business_status('2026-12-20') ->> 'business_synced'), 'false', 'the earlier Manila day is not confirmed by the later day');
reset role;
select ok((select count(*)::integer from public.business_sync_confirmations where business_date = '2026-12-21') >= 3, 'historical confirmation identities remain after later reads');

select * from finish();
rollback;
