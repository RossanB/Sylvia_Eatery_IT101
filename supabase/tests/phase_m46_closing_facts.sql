begin;

select no_plan();

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
) values
  ('00000000-0000-4000-8000-000000000000', '2b460000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'm46-admin@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2b460000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'm46-staff@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2b460000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'm46-kiosk-a@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2b460000-0000-4000-8000-000000000004', 'authenticated', 'authenticated', 'm46-kiosk-b@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '');

insert into public.profiles (id, auth_user_id, role, display_name) values
  ('3b460000-0000-4000-8000-000000000001', '2b460000-0000-4000-8000-000000000001', 'admin', 'M4.6 owner'),
  ('3b460000-0000-4000-8000-000000000002', '2b460000-0000-4000-8000-000000000002', 'staff', 'M4.6 cashier');
insert into public.employees (id, profile_id) values
  ('4b460000-0000-4000-8000-000000000001', '3b460000-0000-4000-8000-000000000001'),
  ('4b460000-0000-4000-8000-000000000002', '3b460000-0000-4000-8000-000000000002');
insert into public.kiosk_devices (id, auth_user_id, label, device_class, activation_state, origin_enabled, last_applied_seq) values
  ('5b460000-0000-4000-8000-000000000003', '2b460000-0000-4000-8000-000000000003', 'M4.6 kiosk A', 'windows_kiosk', 'active', true, 0),
  ('5b460000-0000-4000-8000-000000000004', '2b460000-0000-4000-8000-000000000004', 'M4.6 kiosk B', 'windows_kiosk', 'active', true, 0);

insert into public.closing_days (business_date, day_status, sync_status, checklist, record_version)
values
  ('2026-12-21', 'closed', 'synced', '{}'::jsonb, 2),
  ('2026-12-20', 'closed', 'unsynced', '{}'::jsonb, 1);

select set_config('app.stock_write', 'on', true);
insert into public.products (id, sku, status, name, source_label, base_unit, location_id, record_version)
values ('6b460000-0000-4000-8000-000000000001', 'SYL-00821', 'active', 'M4.6 crackers', 'M4.6 crackers', 'piece', '10000000-0000-4000-8000-000000000001', 1);
insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision)
values ('6b460000-0000-4000-8000-000000000001', 4, true, 1);
insert into public.stock_batches (id, product_id, quantity)
values ('7b460000-0000-4000-8000-000000000001', '6b460000-0000-4000-8000-000000000001', 4);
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
  p_attempt bigint default 2
) returns jsonb language sql as $$
  select jsonb_build_object(
    'generation', 1,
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
grant execute on function pg_temp.declaration(bigint, bigint, date, bigint) to authenticated;

select pg_temp.as_user('2b460000-0000-4000-8000-000000000001');
select is((select public.sync_business_status('2026-12-21') ->> 'close_uploaded'), 'true', 'a closed day reports close uploaded');
select is((select public.sync_business_status('2026-12-21') ->> 'legacy_sync_status'), 'synced', 'legacy closing sync status remains visible');
select is((select public.sync_business_status('2026-12-21') ->> 'missing_declarations'), 'true', 'missing declarations stay a separate fact');
select is((select public.sync_business_status('2026-12-21') ->> 'business_synced'), 'false', 'legacy synced status does not confirm business-wide sync');
select is((select public.sync_business_status(null) ->> 'business_date'), (select (timezone('Asia/Manila', now()))::date::text), 'the default business date is the Asia/Manila day');
select is((select public.sync_business_status('2026-12-20') ->> 'business_synced'), 'false', 'a different Manila business date is evaluated separately');

reset role;
select pg_temp.as_user('2b460000-0000-4000-8000-000000000003');
select is((select public.sync_declare_queue(pg_temp.declaration(1)) ->> 'ok'), 'true', 'the first kiosk can declare the closed day');

reset role;
select pg_temp.as_user('2b460000-0000-4000-8000-000000000001');
select is((select public.sync_business_status('2026-12-21') ->> 'business_synced'), 'false', 'one empty declaration cannot confirm the whole business');

reset role;
select pg_temp.as_user('2b460000-0000-4000-8000-000000000004');
select is((select public.sync_declare_queue(pg_temp.declaration(1)) ->> 'ok'), 'true', 'the second kiosk can declare the closed day');

reset role;
select pg_temp.as_user('2b460000-0000-4000-8000-000000000001');
select is((select public.sync_business_status('2026-12-21') ->> 'business_synced'), 'true', 'valid current declarations can confirm business sync');
select is((select public.sync_business_status('2026-12-21') ->> 'current_freshness'), 'current', 'a confirmed day reports current freshness');
select is((select public.sync_business_status('2026-12-21') ->> 'business_synced'), 'true', 'a repeated status read keeps the same confirmation');
reset role;
select is((select count(*)::integer from public.business_sync_confirmations where business_date = '2026-12-21'), 1, 'the first confirmation stores one history row');
select pg_temp.as_user('2b460000-0000-4000-8000-000000000001');
select is((select public.sync_business_status('2026-12-21') ->> 'business_synced'), 'true', 'another status read still reports the confirmation');
reset role;
select is((select count(*)::integer from public.business_sync_confirmations where business_date = '2026-12-21'), 1, 'a repeated status read does not duplicate the confirmation');

reset role;
select pg_temp.as_user('2b460000-0000-4000-8000-000000000003');
select is(
  (select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '8b460000-0000-4000-8000-000000000001',
    'generation', 1, 'device_seq', 1, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-21T16:30:00Z',
    'type', 'stock_receipt', 'actor_profile_id', '3b460000-0000-4000-8000-000000000002',
    'payload', jsonb_build_object('product_id', '6b460000-0000-4000-8000-000000000001', 'quantity', 1, 'note', 'late receipt')
  ))) -> 'results' -> 0 ->> 'status'),
  'applied',
  'a valid late receipt still applies after the day is closed'
);

reset role;
select is((select day_status from public.closing_days where business_date = '2026-12-21'), 'closed', 'the late receipt leaves the day closed');
select is((select quantity from public.stock_balances where product_id = '6b460000-0000-4000-8000-000000000001'), 5::bigint, 'the late receipt changes quantity');

select pg_temp.as_user('2b460000-0000-4000-8000-000000000001');
select is((select public.sync_business_status('2026-12-21') ->> 'day_status'), 'closed', 'status still reports the day closed after the late receipt');
select is((select public.sync_business_status('2026-12-21') ->> 'business_synced'), 'false', 'the late receipt clears current business sync');
select is((select public.sync_business_status('2026-12-21') -> 'historical_confirmation' ->> 'superseded'), 'true', 'the previous confirmation becomes superseded');
reset role;
select is((select count(*)::integer from public.business_sync_confirmations where business_date = '2026-12-21'), 1, 'the historical confirmation row is preserved');
select ok((select superseded_at is not null from public.business_sync_confirmations where business_date = '2026-12-21'), 'supersession is persisted');

reset role;
select pg_temp.as_user('2b460000-0000-4000-8000-000000000003');
select is((select public.sync_declare_queue(pg_temp.declaration(2, 1)) ->> 'ok'), 'true', 'the first kiosk can declare again after the late receipt');

reset role;
select pg_temp.as_user('2b460000-0000-4000-8000-000000000004');
select is((select public.sync_declare_queue(pg_temp.declaration(2, 0)) ->> 'ok'), 'true', 'the second kiosk can declare again after the late receipt');

reset role;
select pg_temp.as_user('2b460000-0000-4000-8000-000000000001');
select is((select public.sync_business_status('2026-12-21') ->> 'business_synced'), 'true', 'fresh declarations can establish a new current confirmation');
reset role;
select is((select count(*)::integer from public.business_sync_confirmations where business_date = '2026-12-21'), 2, 'reconfirmation adds a second history row');
select is((select count(*)::integer from public.business_sync_confirmations where business_date = '2026-12-21' and superseded_at is null), 1, 'only one confirmation stays current');

reset role;
select pg_temp.as_user('2b460000-0000-4000-8000-000000000004');
select is(
  (select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '8b460000-0000-4000-8000-000000000002',
    'generation', 1, 'device_seq', 1, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-21T16:40:00Z',
    'type', 'stock_receipt', 'actor_profile_id', '3b460000-0000-4000-8000-000000000002',
    'payload', jsonb_build_object('product_id', '6b460000-0000-4000-8000-000000000001', 'quantity', 1, 'note', 'second late receipt')
  ))) -> 'results' -> 0 ->> 'status'),
  'applied',
  'a second late receipt still applies'
);

reset role;
select pg_temp.as_user('2b460000-0000-4000-8000-000000000001');
select is((select public.sync_business_status('2026-12-21') ->> 'business_synced'), 'false', 'the second late receipt supersedes the new confirmation');
reset role;
select is((select count(*)::integer from public.business_sync_confirmations where business_date = '2026-12-21' and superseded_at is not null), 2, 'both earlier confirmations stay superseded');

reset role;
select pg_temp.as_user('2b460000-0000-4000-8000-000000000003');
select is((select public.sync_declare_queue(pg_temp.declaration(3, 1)) ->> 'ok'), 'true', 'the first kiosk can declare after the second late receipt');
reset role;
select pg_temp.as_user('2b460000-0000-4000-8000-000000000004');
select is((select public.sync_declare_queue(pg_temp.declaration(3, 1)) ->> 'ok'), 'true', 'the second kiosk can declare after the second late receipt');
reset role;
select pg_temp.as_user('2b460000-0000-4000-8000-000000000001');
select is((select public.sync_business_status('2026-12-21') ->> 'business_synced'), 'true', 'a second reconfirmation can be established');
select is((select jsonb_array_length(public.sync_business_status('2026-12-21') -> 'confirmation_history')), 3, 'confirmation history keeps every cycle');

reset role;
select pg_temp.as_user('2b460000-0000-4000-8000-000000000003');
select is(
  (select public.sync_push(jsonb_build_array(jsonb_build_object(
    'event_id', '8b460000-0000-4000-8000-000000000003',
    'generation', 1, 'device_seq', 2, 'payload_version', 1, 'schema_version', 1, 'created_at', '2026-12-21T16:50:00Z',
    'type', 'stock_damage', 'actor_profile_id', '3b460000-0000-4000-8000-000000000002',
    'payload', jsonb_build_object('product_id', '6b460000-0000-4000-8000-000000000001', 'quantity', 99, 'note', 'late oversell')
  ))) -> 'results' -> 0 ->> 'status'),
  'rejected',
  'a late oversell stays rejected after the day is closed'
);
reset role;
select is((select day_status from public.closing_days where business_date = '2026-12-21'), 'closed', 'the late rejection leaves the day closed');
select pg_temp.as_user('2b460000-0000-4000-8000-000000000001');
select is((select public.sync_business_status('2026-12-21') ->> 'business_synced'), 'false', 'an unresolved late conflict cannot keep business sync true');
select is((select public.sync_business_status('2026-12-21') ->> 'unresolved_conflicts'), 'true', 'the late conflict stays a separate fact');

reset role;
update public.device_declarations
set freshness_expires_at = now() - interval '1 minute'
where device_id = '5b460000-0000-4000-8000-000000000003';
select pg_temp.as_user('2b460000-0000-4000-8000-000000000001');
select is((select public.sync_business_status('2026-12-21') ->> 'stale_declarations'), 'true', 'an expired declaration is reported as stale');
select is((select public.sync_business_status('2026-12-21') ->> 'business_synced'), 'false', 'stale freshness cannot keep business sync true');

reset role;
update public.kiosk_devices set generation = 2, last_applied_seq = 0 where id = '5b460000-0000-4000-8000-000000000003';
select pg_temp.as_user('2b460000-0000-4000-8000-000000000001');
select is((select public.sync_business_status('2026-12-21') ->> 'missing_declarations'), 'true', 'a replaced generation invalidates the old declaration');
select is((select public.sync_business_status('2026-12-21') ->> 'business_synced'), 'false', 'generation replacement cannot keep business sync true');

reset role;
update public.kiosk_devices
set origin_enabled = false, activation_state = 'disabled'
where id in ('5b460000-0000-4000-8000-000000000003', '5b460000-0000-4000-8000-000000000004');
select pg_temp.as_user('2b460000-0000-4000-8000-000000000001');
select is((select public.sync_business_status('2026-12-21') ->> 'eligible_origin_devices'), '0', 'zero eligible devices remain visible');
select is((select public.sync_business_status('2026-12-21') ->> 'business_synced'), 'false', 'zero eligible devices cannot confirm business sync');

select * from finish();
rollback;
