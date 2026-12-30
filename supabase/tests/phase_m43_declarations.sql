begin;

select no_plan();

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
) values
  ('00000000-0000-4000-8000-000000000000', '2f000000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'm43-admin@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2f000000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'm43-kiosk@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2f000000-0000-4000-8000-000000000004', 'authenticated', 'authenticated', 'm43-kiosk-b@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2f000000-0000-4000-8000-000000000005', 'authenticated', 'authenticated', 'm43-pending@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2f000000-0000-4000-8000-00000000000a', 'authenticated', 'authenticated', 'm43-origin-off@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '');

insert into public.profiles (id, auth_user_id, role, display_name) values
  ('3f000000-0000-4000-8000-000000000001', '2f000000-0000-4000-8000-000000000001', 'admin', 'M4.3 owner');
insert into public.employees (id, profile_id) values
  ('4f000000-0000-4000-8000-000000000001', '3f000000-0000-4000-8000-000000000001');

insert into public.kiosk_devices (id, auth_user_id, label, device_class, activation_state, origin_enabled) values
  ('5f000000-0000-4000-8000-000000000003', '2f000000-0000-4000-8000-000000000003', 'M4.3 kiosk', 'windows_kiosk', 'active', true),
  ('5f000000-0000-4000-8000-000000000004', '2f000000-0000-4000-8000-000000000004', 'M4.3 second kiosk', 'windows_kiosk', 'active', true),
  ('5f000000-0000-4000-8000-00000000000a', '2f000000-0000-4000-8000-00000000000a', 'M4.3 origin off', 'windows_kiosk', 'active', false);
insert into public.kiosk_devices (id, auth_user_id, label) values
  ('5f000000-0000-4000-8000-000000000005', '2f000000-0000-4000-8000-000000000005', 'M4.3 pending device');

insert into public.closing_days (business_date, day_status, sync_status, checklist, record_version)
values ('2026-12-21', 'closed', 'unsynced', '{}'::jsonb, 2);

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
  p_generation integer default 1,
  p_attempt bigint default 2,
  p_pending integer default 0,
  p_conflict integer default 0
) returns jsonb language sql as $$
  select jsonb_build_object(
    'generation', p_generation,
    'declaration_seq', p_seq,
    'business_date', '2026-12-21',
    'close_attempt', p_attempt,
    'last_applied_seq', 0,
    'last_acked_seq', 0,
    'pending_count', p_pending,
    'rejected_count', 0,
    'held_count', 0,
    'conflict_count', p_conflict
  );
$$;
grant execute on function pg_temp.declaration(bigint, integer, bigint, integer, integer) to authenticated;

select pg_temp.as_user('2f000000-0000-4000-8000-000000000001');
select is(
  (select public.sync_business_status('2026-12-21') ->> 'unknown_device'),
  'true',
  'missing declarations leave business status unknown'
);
select is(
  (select public.sync_business_status('2026-12-21') ->> 'business_synced'),
  'false',
  'a closed day without declarations is not business-wide synced'
);
select is(
  (select public.sync_business_status('2026-12-21') ->> 'close_uploaded'),
  'true',
  'close uploaded remains a separate fact from business sync'
);

reset role;
select pg_temp.as_user('2f000000-0000-4000-8000-000000000003');
select is(
  (select public.sync_declare_queue(pg_temp.declaration(1)) ->> 'ok'),
  'true',
  'an origin-enabled kiosk can declare its queue'
);
select is(
  (select public.sync_declare_queue(pg_temp.declaration(1)) ->> 'error'),
  'stale_declaration',
  'a replayed declaration sequence is refused'
);
select is(
  (select public.sync_declare_queue(pg_temp.declaration(2, 9)) ->> 'error'),
  'stale_generation',
  'a wrong-generation declaration is refused'
);
select is(
  (select public.sync_declare_queue(pg_temp.declaration(2, 1, 1)) ->> 'error'),
  'wrong_attempt',
  'a wrong closing attempt is refused'
);

reset role;
select is(
  (select declaration_seq from public.device_declarations where device_id = '5f000000-0000-4000-8000-000000000003'),
  1::bigint,
  'a refused declaration does not overwrite the stored sequence'
);

select pg_temp.as_user('2f000000-0000-4000-8000-000000000003');
select is(
  (select public.sync_declare_queue(pg_temp.declaration(2, 1, 2, 3)) ->> 'ok'),
  'true',
  'a newer declaration sequence can replace older pending evidence'
);

reset role;
select is(
  (select pending_count from public.device_declarations where device_id = '5f000000-0000-4000-8000-000000000003'),
  3,
  'the newer declaration stores the later pending count'
);

select pg_temp.as_user('2f000000-0000-4000-8000-000000000003');
select is(
  (select public.sync_declare_queue(pg_temp.declaration(1, 1, 2, 0)) ->> 'error'),
  'stale_declaration',
  'an older declaration sequence cannot overwrite newer pending evidence'
);

reset role;
insert into public.sync_rejections (device_id, generation, device_seq, event_id, payload_hash, reason)
values ('5f000000-0000-4000-8000-000000000003', 1, 1, '8f000000-0000-4000-8000-000000000001', 'm43-hash', 'batch_cannot_absorb');

select pg_temp.as_user('2f000000-0000-4000-8000-000000000003');
select is(
  (select public.sync_declare_queue(pg_temp.declaration(3, 1, 2, 0)) ->> 'error'),
  'empty_claim_contradicted',
  'an empty claim is refused while the cloud still has a rejected head'
);

reset role;
delete from public.sync_rejections where device_id = '5f000000-0000-4000-8000-000000000003';
insert into public.stock_conflicts (event_id, device_id, generation, device_seq, payload_hash, reason)
values ('8f000000-0000-4000-8000-000000000002', '5f000000-0000-4000-8000-000000000003', 1, 1, 'm43-conflict', 'batch_cannot_absorb');

select pg_temp.as_user('2f000000-0000-4000-8000-000000000003');
select is(
  (select public.sync_declare_queue(pg_temp.declaration(3, 1, 2, 0)) ->> 'error'),
  'empty_claim_contradicted',
  'an empty claim is refused while an open stock conflict exists'
);

reset role;
select pg_temp.as_user('2f000000-0000-4000-8000-000000000001');
select is(
  (select public.sync_business_status('2026-12-21') ->> 'unresolved_conflicts'),
  'true',
  'an open conflict keeps business status unresolved'
);
select is(
  (select public.sync_business_status('2026-12-21') ->> 'business_synced'),
  'false',
  'an empty claimed queue with an open conflict is not synced'
);

reset role;
update public.stock_conflicts set status = 'resolved', resolved_at = now() where event_id = '8f000000-0000-4000-8000-000000000002';
select pg_temp.as_user('2f000000-0000-4000-8000-000000000003');
select is(
  (select public.sync_declare_queue(pg_temp.declaration(3)) ->> 'ok'),
  'true',
  'a later empty declaration is accepted after the conflict is resolved'
);
select pg_temp.as_user('2f000000-0000-4000-8000-000000000004');
select is(
  (select public.sync_declare_queue(pg_temp.declaration(1)) ->> 'ok'),
  'true',
  'the second origin-enabled kiosk can declare the same close attempt'
);

reset role;
select pg_temp.as_user('2f000000-0000-4000-8000-000000000001');
select is(
  (select public.sync_business_status('2026-12-21') ->> 'business_synced'),
  'true',
  'current declarations from every eligible device can confirm business sync'
);
select ok(
  (select public.sync_business_status('2026-12-21') -> 'historical_confirmation') is not null,
  'a successful confirmation is stored as historical evidence'
);

reset role;
update public.device_declarations
set freshness_expires_at = now() - interval '1 minute'
where device_id = '5f000000-0000-4000-8000-000000000003';
select pg_temp.as_user('2f000000-0000-4000-8000-000000000001');
select is(
  (select public.sync_business_status('2026-12-21') ->> 'current_freshness'),
  'stale',
  'an expired declaration makes current freshness stale'
);
select is(
  (select public.sync_business_status('2026-12-21') ->> 'business_synced'),
  'false',
  'stale freshness is not current business sync'
);
select ok(
  (select public.sync_business_status('2026-12-21') -> 'historical_confirmation') is not null,
  'historical confirmation remains after freshness expiry'
);

reset role;
select pg_temp.as_user('2f000000-0000-4000-8000-000000000005');
select throws_ok(
  $$select public.sync_declare_queue(pg_temp.declaration(1))$$,
  '42501',
  'device_unauthorized',
  'an unclassified pending device cannot declare'
);
select throws_ok(
  $$select public.sync_business_status('2026-12-21')$$,
  '42501',
  'admin_required',
  'an unclassified pending device cannot read business status'
);

reset role;
select pg_temp.as_user('2f000000-0000-4000-8000-00000000000a');
select throws_ok(
  $$select public.sync_declare_queue(pg_temp.declaration(1))$$,
  '42501',
  'device_unauthorized',
  'an origin-disabled kiosk cannot declare'
);

reset role;
update public.kiosk_devices
set origin_enabled = false, activation_state = 'disabled'
where device_class = 'windows_kiosk' and origin_enabled;
select pg_temp.as_user('2f000000-0000-4000-8000-000000000001');
select is(
  (select public.sync_business_status('2026-12-21') ->> 'eligible_origin_devices'),
  '0',
  'disabling origin devices leaves zero eligible origin devices'
);
select is(
  (select public.sync_business_status('2026-12-21') ->> 'business_synced'),
  'false',
  'zero eligible origin-enabled devices cannot vacuously confirm business sync'
);

select * from finish();
rollback;
