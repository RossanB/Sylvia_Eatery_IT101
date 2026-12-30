begin;

select no_plan();

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
) values
  ('00000000-0000-4000-8000-000000000000', '2e100000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'b11-dec-admin@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2e100000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'b11-dec-kiosk@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2e100000-0000-4000-8000-000000000004', 'authenticated', 'authenticated', 'b11-dec-kiosk-b@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '');

insert into public.profiles (id, auth_user_id, role, display_name) values
  ('3e100000-0000-4000-8000-000000000001', '2e100000-0000-4000-8000-000000000001', 'admin', 'Batch 1.1 declaration owner');
insert into public.employees (id, profile_id) values
  ('4e100000-0000-4000-8000-000000000001', '3e100000-0000-4000-8000-000000000001');
insert into public.kiosk_devices (id, auth_user_id, label, device_class, activation_state, origin_enabled, last_applied_seq) values
  ('5e100000-0000-4000-8000-000000000003', '2e100000-0000-4000-8000-000000000003', 'Batch 1.1 declaration kiosk', 'windows_kiosk', 'active', true, 2),
  ('5e100000-0000-4000-8000-000000000004', '2e100000-0000-4000-8000-000000000004', 'Batch 1.1 declaration kiosk B', 'windows_kiosk', 'active', true, 0);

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
  p_applied bigint,
  p_acked bigint,
  p_pending integer default 0,
  p_rejected integer default 0,
  p_conflict integer default 0
) returns jsonb language sql as $$
  select jsonb_build_object(
    'generation', 1,
    'declaration_seq', p_seq,
    'business_date', '2026-12-21',
    'close_attempt', 2,
    'last_applied_seq', p_applied,
    'last_acked_seq', p_acked,
    'pending_count', p_pending,
    'rejected_count', p_rejected,
    'held_count', 0,
    'conflict_count', p_conflict
  );
$$;
grant execute on function pg_temp.declaration(bigint, bigint, bigint, integer, integer, integer) to authenticated;

select pg_temp.as_user('2e100000-0000-4000-8000-000000000003');
select is((select public.sync_declare_queue(pg_temp.declaration(1, 1, 1)) ->> 'error'), 'stale_sequence', 'a declaration behind cloud progress is refused');
select is((select public.sync_declare_queue(pg_temp.declaration(1, 3, 3)) ->> 'error'), 'future_sequence', 'a declaration ahead of cloud progress is refused');
select is((select public.sync_declare_queue(pg_temp.declaration(1, 2, 3)) ->> 'error'), 'contradictory_sequence', 'an acknowledgement beyond the applied sequence is refused');
select is((select public.sync_declare_queue(pg_temp.declaration(1, 2, 1)) ->> 'error'), 'contradictory_sequence', 'an empty pending claim with an older acknowledgement is refused');
select is(
  (select public.sync_declare_queue(jsonb_build_object(
    'generation', 1, 'declaration_seq', 1, 'business_date', '2026-12-21', 'close_attempt', 2,
    'last_applied_seq', 2, 'pending_count', 0, 'rejected_count', 0, 'held_count', 0, 'conflict_count', 0
  )) ->> 'error'),
  'invalid_declaration',
  'an incomplete declaration is refused'
);
select is((select public.sync_declare_queue(pg_temp.declaration(1, 2, 2)) ->> 'ok'), 'true', 'a declaration that matches cloud progress is accepted');

reset role;
select pg_temp.as_user('2e100000-0000-4000-8000-000000000004');
select is((select public.sync_declare_queue(pg_temp.declaration(1, 0, 0)) ->> 'ok'), 'true', 'the second kiosk can declare matching zero progress');

reset role;
select pg_temp.as_user('2e100000-0000-4000-8000-000000000001');
select is((select public.sync_business_status('2026-12-21') ->> 'business_synced'), 'true', 'matching current declarations can confirm business sync');

reset role;
update public.kiosk_devices set last_applied_seq = 3 where id = '5e100000-0000-4000-8000-000000000003';
select pg_temp.as_user('2e100000-0000-4000-8000-000000000001');
select is((select public.sync_business_status('2026-12-21') ->> 'unknown_device'), 'true', 'later cloud progress invalidates the earlier declaration');
select is((select public.sync_business_status('2026-12-21') ->> 'business_synced'), 'false', 'an invalidated declaration cannot keep business sync true');

reset role;
insert into public.sync_rejections (device_id, generation, device_seq, event_id, payload_hash, reason)
values ('5e100000-0000-4000-8000-000000000003', 1, 4, '8e100000-0000-4000-8000-000000000001', 'b11-hash', 'batch_cannot_absorb');
select pg_temp.as_user('2e100000-0000-4000-8000-000000000003');
select is((select public.sync_declare_queue(pg_temp.declaration(2, 3, 3, 1, 0, 0)) ->> 'error'), 'contradictory_counts', 'a pending declaration that hides a cloud rejection is refused');
select is((select public.sync_declare_queue(pg_temp.declaration(2, 3, 2, 1, 1, 0)) ->> 'ok'), 'true', 'a declaration that reports the cloud rejection is accepted');

reset role;
select pg_temp.as_user('2e100000-0000-4000-8000-000000000001');
select is((select public.sync_business_status('2026-12-21') ->> 'business_synced'), 'false', 'a current rejection keeps business sync false');

select * from finish();
rollback;
