begin;

select no_plan();

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
) values
  ('00000000-0000-4000-8000-000000000000', '23000000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'phase21-a@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '23000000-0000-4000-8000-000000000005', 'authenticated', 'authenticated', 'phase21-b@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '23000000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'phase21-admin@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '23000000-0000-4000-8000-000000000004', 'authenticated', 'authenticated', 'phase21-device@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '23000000-0000-4000-8000-000000000006', 'authenticated', 'authenticated', 'phase21-device-2@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '23000000-0000-4000-8000-000000000007', 'authenticated', 'authenticated', 'phase21-device-3@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '');

insert into public.profiles (id, auth_user_id, role, display_name) values
  ('33000000-0000-4000-8000-000000000002', '23000000-0000-4000-8000-000000000002', 'staff', 'Cashier A'),
  ('33000000-0000-4000-8000-000000000005', '23000000-0000-4000-8000-000000000005', 'staff', 'Cashier B'),
  ('33000000-0000-4000-8000-000000000003', '23000000-0000-4000-8000-000000000003', 'admin', 'Phase owner');
insert into public.employees (id, profile_id) values
  ('43000000-0000-4000-8000-000000000002', '33000000-0000-4000-8000-000000000002'),
  ('43000000-0000-4000-8000-000000000005', '33000000-0000-4000-8000-000000000005'),
  ('43000000-0000-4000-8000-000000000003', '33000000-0000-4000-8000-000000000003');
insert into public.kiosk_devices (id, auth_user_id, label, device_class, activation_state, origin_enabled) values
  ('53000000-0000-4000-8000-000000000001', '23000000-0000-4000-8000-000000000004', 'Attendance kiosk', 'windows_kiosk', 'active', true),
  ('53000000-0000-4000-8000-000000000002', '23000000-0000-4000-8000-000000000006', 'Stock kiosk', 'windows_kiosk', 'active', true),
  ('53000000-0000-4000-8000-000000000003', '23000000-0000-4000-8000-000000000007', 'Rejection kiosk', 'windows_kiosk', 'active', true);

select set_config('app.stock_write', 'on', true);
insert into public.products (id, sku, status, name, source_label, base_unit, location_id, record_version)
values
  ('63000000-0000-4000-8000-000000000001', 'SYL-00801', 'active', 'Count biscuit', 'Count biscuit', 'piece', '10000000-0000-4000-8000-000000000001', 1),
  ('63000000-0000-4000-8000-000000000002', 'SYL-00802', 'active', 'Reject biscuit', 'Reject biscuit', 'piece', '10000000-0000-4000-8000-000000000001', 1),
  ('63000000-0000-4000-8000-000000000003', 'SYL-00803', 'active', 'Stale biscuit', 'Stale biscuit', 'piece', '10000000-0000-4000-8000-000000000001', 1),
  ('63000000-0000-4000-8000-000000000004', 'SYL-00804', 'active', 'History biscuit', 'History biscuit', 'piece', '10000000-0000-4000-8000-000000000001', 1),
  ('63000000-0000-4000-8000-000000000005', 'SYL-00805', 'active', 'Line A', 'Line A', 'piece', '10000000-0000-4000-8000-000000000001', 1),
  ('63000000-0000-4000-8000-000000000006', 'SYL-00806', 'active', 'Line B', 'Line B', 'piece', '10000000-0000-4000-8000-000000000001', 1),
  ('63000000-0000-4000-8000-000000000007', 'SYL-00807', 'active', 'Blocked biscuit', 'Blocked biscuit', 'piece', '10000000-0000-4000-8000-000000000001', 1),
  ('63000000-0000-4000-8000-000000000008', 'SYL-00808', 'active', 'Expired biscuit', 'Expired biscuit', 'piece', '10000000-0000-4000-8000-000000000001', 1),
  ('63000000-0000-4000-8000-000000000009', 'SYL-00809', 'active', 'Opening biscuit', 'Opening biscuit', 'piece', '10000000-0000-4000-8000-000000000001', 1),
  ('63000000-0000-4000-8000-000000000010', 'SYL-00810', 'active', 'Expiry biscuit', 'Expiry biscuit', 'piece', '10000000-0000-4000-8000-000000000001', 1);
insert into public.stock_balances (product_id, quantity, has_baseline)
select id, null, false from public.products where sku like 'SYL-008%';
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

create function pg_temp.use_sub(p_sub text)
returns void language plpgsql as $$
declare
  sid uuid;
begin
  sid := pg_temp.ensure_session(p_sub::uuid);
  perform set_config('request.jwt.claim.sub', p_sub, true);
  perform set_config('request.jwt.claims', json_build_object('sub', p_sub, 'role', 'authenticated', 'session_id', sid)::text, true);
end;
$$;

create function pg_temp.ev(
  p_id uuid, p_seq bigint, p_type text, p_actor uuid, p_device uuid, p_payload jsonb,
  p_base bigint default null, p_created text default '2026-12-16T01:00:00Z'
) returns jsonb language sql as $$
  select jsonb_build_object(
    'event_id', p_id, 'generation', 1, 'device_seq', p_seq, 'payload_version', 1, 'schema_version', 1,
    'created_at', p_created, 'type', p_type, 'actor_profile_id', p_actor, 'device_id', p_device,
    'base_version', p_base, 'payload', p_payload
  );
$$;

create function pg_temp.next_seq(p_device uuid)
returns bigint language sql security definer set search_path = '' as $$
  select last_applied_seq + 1 from public.kiosk_devices where id = p_device;
$$;

create function pg_temp.event_seq(p_event uuid)
returns bigint language sql security definer set search_path = '' as $$
  select device_seq from public.applied_events where event_id = p_event;
$$;

create function pg_temp.void_seq(p_event uuid)
returns bigint language sql security definer set search_path = '' as $$
  select device_seq from public.sequence_voids where rejected_event_id = p_event;
$$;

create function pg_temp.push_device(
  p_device uuid, p_id uuid, p_type text, p_actor uuid, p_payload jsonb,
  p_base bigint default null, p_created text default '2026-12-16T01:00:00Z'
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  seq bigint;
begin
  seq := pg_temp.next_seq(p_device);
  return public.sync_push(jsonb_build_array(pg_temp.ev(p_id, seq, p_type, p_actor, p_device, p_payload, p_base, p_created)));
end;
$$;

create temp table phase21_ref (label text primary key, id uuid);
grant all on table phase21_ref to authenticated;

select pg_temp.use_sub('23000000-0000-4000-8000-000000000003');
set local role authenticated;

select throws_ok(
  $$select public.sync_push('[]'::jsonb)$$,
  '42501',
  'device_unauthorized',
  'an administrator session cannot push kiosk events'
);

select pg_temp.use_sub('23000000-0000-4000-8000-000000000004');

select is(
  (select bool_and(item->>'status' = 'applied')
   from jsonb_array_elements(public.sync_push(jsonb_build_array(
     pg_temp.ev('83000000-0000-4000-8000-000000000001', 1, 'attendance_clock_in', '33000000-0000-4000-8000-000000000005', '53000000-0000-4000-8000-000000000001', jsonb_build_object('employee_id', '43000000-0000-4000-8000-000000000005', 'occurred_at', '2026-12-16T02:00:00Z')),
     pg_temp.ev('83000000-0000-4000-8000-000000000002', 2, 'attendance_clock_in', '33000000-0000-4000-8000-000000000002', '53000000-0000-4000-8000-000000000001', jsonb_build_object('employee_id', '43000000-0000-4000-8000-000000000002', 'occurred_at', '2026-12-16T02:00:00Z')),
     pg_temp.ev('83000000-0000-4000-8000-000000000003', 3, 'attendance_break_start', '33000000-0000-4000-8000-000000000005', '53000000-0000-4000-8000-000000000001', jsonb_build_object('employee_id', '43000000-0000-4000-8000-000000000005', 'occurred_at', '2026-12-16T02:10:00Z')),
     pg_temp.ev('83000000-0000-4000-8000-000000000004', 4, 'attendance_break_start', '33000000-0000-4000-8000-000000000002', '53000000-0000-4000-8000-000000000001', jsonb_build_object('employee_id', '43000000-0000-4000-8000-000000000002', 'occurred_at', '2026-12-16T02:05:00Z')),
     pg_temp.ev('83000000-0000-4000-8000-000000000005', 5, 'attendance_break_end', '33000000-0000-4000-8000-000000000005', '53000000-0000-4000-8000-000000000001', jsonb_build_object('employee_id', '43000000-0000-4000-8000-000000000005', 'occurred_at', '2026-12-16T02:20:00Z')),
     pg_temp.ev('83000000-0000-4000-8000-000000000006', 6, 'attendance_break_end', '33000000-0000-4000-8000-000000000002', '53000000-0000-4000-8000-000000000001', jsonb_build_object('employee_id', '43000000-0000-4000-8000-000000000002', 'occurred_at', '2026-12-16T02:15:00Z')),
     pg_temp.ev('83000000-0000-4000-8000-000000000007', 7, 'attendance_clock_out', '33000000-0000-4000-8000-000000000005', '53000000-0000-4000-8000-000000000001', jsonb_build_object('employee_id', '43000000-0000-4000-8000-000000000005', 'occurred_at', '2026-12-16T02:30:00Z')),
     pg_temp.ev('83000000-0000-4000-8000-000000000008', 8, 'attendance_clock_out', '33000000-0000-4000-8000-000000000002', '53000000-0000-4000-8000-000000000001', jsonb_build_object('employee_id', '43000000-0000-4000-8000-000000000002', 'occurred_at', '2026-12-16T02:40:00Z')),
     pg_temp.ev('83000000-0000-4000-8000-000000000009', 9, 'attendance_clock_in', '33000000-0000-4000-8000-000000000002', '53000000-0000-4000-8000-000000000001', jsonb_build_object('employee_id', '43000000-0000-4000-8000-000000000002', 'occurred_at', '2026-12-16T14:00:00Z')),
     pg_temp.ev('83000000-0000-4000-8000-000000000010', 10, 'attendance_clock_out', '33000000-0000-4000-8000-000000000002', '53000000-0000-4000-8000-000000000001', jsonb_build_object('employee_id', '43000000-0000-4000-8000-000000000002', 'occurred_at', '2026-12-16T22:00:00Z'))
   ))->'results') item),
  true,
  'two employees clock in, break, and clock out through the device sync RPC'
);

select is(
  (public.sync_push(jsonb_build_array(pg_temp.ev(
    '83000000-0000-4000-8000-000000000001', 1, 'attendance_clock_in', '33000000-0000-4000-8000-000000000005', '53000000-0000-4000-8000-000000000001',
    jsonb_build_object('employee_id', '43000000-0000-4000-8000-000000000005', 'occurred_at', '2026-12-16T02:00:00Z')
  )))->'results'->0->>'status'),
  'duplicate',
  'delivering the same clock-in again is harmless'
);

reset role;
select is((select count(*) from public.attendance_events where employee_id = '43000000-0000-4000-8000-000000000002'), 6::bigint, 'employee A has six original events');
select is((select count(*) from public.attendance_events where employee_id = '43000000-0000-4000-8000-000000000005'), 4::bigint, 'employee B has four original events');
select is((select count(*) from public.attendance_shifts where employee_id = '43000000-0000-4000-8000-000000000002' and clock_out_at is not null), 2::bigint, 'employee A has two closed shifts');
select is((select count(*) from public.attendance_shifts where employee_id = '43000000-0000-4000-8000-000000000005' and clock_out_at is not null), 1::bigint, 'employee B has one closed shift');
select is((select count(*) from public.attendance_breaks breaks join public.attendance_shifts shifts on shifts.id = breaks.shift_id where shifts.employee_id in ('43000000-0000-4000-8000-000000000002', '43000000-0000-4000-8000-000000000005') and breaks.ended_at is not null), 2::bigint, 'each break was closed');
select ok(exists (
  select 1 from public.attendance_shifts
  where employee_id = '43000000-0000-4000-8000-000000000002'
    and clock_in_at = '2026-12-16T14:00:00Z' and clock_out_at = '2026-12-16T22:00:00Z'
), 'an overnight shift is stored');
select is(
  (timezone('Asia/Manila', '2026-12-16T22:00:00Z'::timestamptz))::date - (timezone('Asia/Manila', '2026-12-16T14:00:00Z'::timestamptz))::date,
  1,
  'that shift crosses midnight in Manila'
);
select is((select count(*) from public.attendance_events where id = '83000000-0000-4000-8000-000000000002' and employee_id = '43000000-0000-4000-8000-000000000002'), 1::bigint, 'the clock-in row is the employee named in the event');
select throws_ok(
  $$update public.attendance_events set occurred_at = occurred_at where id = '83000000-0000-4000-8000-000000000002'$$,
  '42501', 'append_only', 'original attendance events stay immutable'
);
set local role authenticated;

select is((pg_temp.push_device('53000000-0000-4000-8000-000000000001', '83000000-0000-4000-8000-000000000011', 'attendance_clock_in', '33000000-0000-4000-8000-000000000002', jsonb_build_object('employee_id', '43000000-0000-4000-8000-000000000002', 'occurred_at', 'infinity'))->'results'->0->>'reason'), 'bad_time', 'a non-finite attendance time is rejected');
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000001', '83000000-0000-4000-8000-000000000011', 'attendance_clock_in', '33000000-0000-4000-8000-000000000002', jsonb_build_object('employee_id', '43000000-0000-4000-8000-000000000002', 'occurred_at', '2026-12-17T01:00:00Z'))->'results'->0->>'status'), 'applied', 'the same event id can be corrected and retried');
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000001', '83000000-0000-4000-8000-000000000012', 'attendance_break_start', '33000000-0000-4000-8000-000000000002', jsonb_build_object('employee_id', '43000000-0000-4000-8000-000000000002', 'occurred_at', '2026-12-17T01:10:00Z'))->'results'->0->>'status'), 'applied', 'the break starts inside the shift');
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000001', '83000000-0000-4000-8000-000000000013', 'attendance_clock_out', '33000000-0000-4000-8000-000000000002', jsonb_build_object('employee_id', '43000000-0000-4000-8000-000000000002', 'occurred_at', '2026-12-17T01:20:00Z'))->'results'->0->>'reason'), 'break_open', 'an open break blocks an ordinary clock-out');
reset role;
select ok(exists (
  select 1 from public.attendance_shifts shifts
  join public.attendance_breaks breaks on breaks.shift_id = shifts.id
  where shifts.employee_id = '43000000-0000-4000-8000-000000000002' and shifts.clock_out_at is null and breaks.ended_at is null
), 'the rejected clock-out leaves the shift and break open');
set local role authenticated;
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000001', '83000000-0000-4000-8000-000000000013', 'attendance_break_end', '33000000-0000-4000-8000-000000000002', jsonb_build_object('employee_id', '43000000-0000-4000-8000-000000000002', 'occurred_at', '2026-12-17T01:15:00Z'))->'results'->0->>'status'), 'applied', 'the rejected head can be retried as the break end');
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000001', '83000000-0000-4000-8000-000000000014', 'attendance_clock_out', '33000000-0000-4000-8000-000000000002', jsonb_build_object('employee_id', '43000000-0000-4000-8000-000000000002', 'occurred_at', '2026-12-17T01:30:00Z'))->'results'->0->>'status'), 'applied', 'clock-out follows the completed break');

select is((pg_temp.push_device('53000000-0000-4000-8000-000000000001', '83000000-0000-4000-8000-000000000015', 'attendance_clock_in', '33000000-0000-4000-8000-000000000002', jsonb_build_object('employee_id', '43000000-0000-4000-8000-000000000002', 'occurred_at', '2026-12-17T02:00:00Z'))->'results'->0->>'status'), 'applied', 'a later shift can start');
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000001', '83000000-0000-4000-8000-000000000016', 'attendance_break_start', '33000000-0000-4000-8000-000000000002', jsonb_build_object('employee_id', '43000000-0000-4000-8000-000000000002', 'occurred_at', '2026-12-17T02:10:00Z'))->'results'->0->>'status'), 'applied', 'the correction shift has an open break');
reset role;
insert into phase21_ref (label, id)
select 'correct-shift', id from public.attendance_shifts
where employee_id = '43000000-0000-4000-8000-000000000002' and clock_out_at is null;
set local role authenticated;
select pg_temp.use_sub('23000000-0000-4000-8000-000000000003');
select is(
  (public.admin_correct_attendance((select id from phase21_ref where label = 'correct-shift'), '2026-12-17T02:00:00Z', '2026-12-17T02:40:00Z', 'Closed by admin', 1, null)->>'error'),
  'End the open break before closing this shift.',
  'closing an open break requires an explicit break end'
);
select is(
  (public.admin_correct_attendance((select id from phase21_ref where label = 'correct-shift'), '2026-12-17T02:00:00Z', '2026-12-17T02:40:00Z', 'Closed by admin', 99, '2026-12-17T02:20:00Z')->>'error'),
  'version_conflict',
  'a stale attendance version is rejected'
);
select is(
  (public.admin_correct_attendance((select id from phase21_ref where label = 'correct-shift'), '2026-12-17T02:00:00Z', '2026-12-17T01:00:00Z', 'Closed by admin', 1, null)->>'error'),
  'That interval is negative.',
  'a negative attendance interval is rejected'
);
select is(
  (public.admin_correct_attendance((select id from phase21_ref where label = 'correct-shift'), '2026-12-17T02:00:00Z', '2026-12-17T02:40:00Z', 'Closed by admin', 1, '2026-12-17T02:20:00Z')->>'ok')::boolean,
  true,
  'the administrator resolves the break and the shift together'
);
reset role;
select is((select count(*) from public.attendance_events where shift_id = (select id from phase21_ref where label = 'correct-shift') and event_type = 'attendance_clock_out'), 0::bigint, 'the correction does not rewrite original clock events');
select is((select count(*) from public.attendance_audit where shift_id = (select id from phase21_ref where label = 'correct-shift')), 1::bigint, 'the correction keeps an audit row');
select is((select record_version from public.attendance_shifts where id = (select id from phase21_ref where label = 'correct-shift')), 2::bigint, 'the correction advances the shift version');
select ok((select ended_at is not null from public.attendance_breaks where shift_id = (select id from phase21_ref where label = 'correct-shift')), 'the open break was closed in the same correction');
set local role authenticated;
select pg_temp.use_sub('23000000-0000-4000-8000-000000000004');

select is((pg_temp.push_device('53000000-0000-4000-8000-000000000001', '83000000-0000-4000-8000-000000000017', 'attendance_clock_in', '33000000-0000-4000-8000-000000000002', jsonb_build_object('employee_id', '43000000-0000-4000-8000-000000000002', 'occurred_at', '2026-12-17T04:00:00Z'))->'results'->0->>'status'), 'applied', 'another shift starts after the correction');
select pg_temp.use_sub('23000000-0000-4000-8000-000000000003');
select is(
  (public.admin_correct_attendance((select id from phase21_ref where label = 'correct-shift'), '2026-12-17T02:00:00Z', '2026-12-17T05:00:00Z', 'Overlap attempt', 2, null)->>'error'),
  'That correction overlaps another shift.',
  'an overlapping correction is rejected'
);
select pg_temp.use_sub('23000000-0000-4000-8000-000000000004');
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000001', '83000000-0000-4000-8000-000000000018', 'attendance_clock_in', '33000000-0000-4000-8000-000000000005', jsonb_build_object('employee_id', '43000000-0000-4000-8000-000000000005', 'occurred_at', '2026-12-17T03:00:00Z'))->'results'->0->>'status'), 'applied', 'employee B starts a separate shift');
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000001', '83000000-0000-4000-8000-000000000019', 'attendance_break_start', '33000000-0000-4000-8000-000000000005', jsonb_build_object('employee_id', '43000000-0000-4000-8000-000000000005', 'occurred_at', '2026-12-17T03:10:00Z'))->'results'->0->>'status'), 'applied', 'employee B starts a break');
reset role;
insert into phase21_ref (label, id)
select 'b-shift', id from public.attendance_shifts
where employee_id = '43000000-0000-4000-8000-000000000005' and clock_out_at is null;
insert into phase21_ref (label, id)
select 'correction-commands', null where false;
select is((select count(*) from public.sync_commands where command_type = 'attendance_correction'), 1::bigint, 'the browser correction produced one command') ;
set local role authenticated;
select pg_temp.use_sub('23000000-0000-4000-8000-000000000004');
select is((pg_temp.push_device(
  '53000000-0000-4000-8000-000000000001', '83000000-0000-4000-8000-000000000020', 'attendance_correction', '33000000-0000-4000-8000-000000000003',
  jsonb_build_object(
    'shift_id', (select id from phase21_ref where label = 'b-shift'),
    'employee_id', '43000000-0000-4000-8000-000000000005',
    'clock_in', '2026-12-17T03:00:00Z',
    'clock_out', '2026-12-17T03:40:00Z',
    'break_end', '2026-12-17T03:20:00Z',
    'reason', 'Kiosk correction'
  ), 1
)->'results'->0->>'status'), 'applied', 'the kiosk correction uses the same validation');
reset role;
select is((select count(*) from public.sync_commands where command_type = 'attendance_correction'), 1::bigint, 'a kiosk correction is not echoed as a cloud command');
select is((select count(*) from public.attendance_events where shift_id = (select id from phase21_ref where label = 'b-shift') and event_type = 'attendance_clock_out'), 0::bigint, 'the kiosk correction also leaves the original events unchanged');
set local role authenticated;
select pg_temp.use_sub('23000000-0000-4000-8000-000000000004');

select is((pg_temp.push_device('53000000-0000-4000-8000-000000000001', '83000000-0000-4000-8000-000000000021', 'attendance_clock_in', '33000000-0000-4000-8000-000000000002', jsonb_build_object('employee_id', '43000000-0000-4000-8000-000000000002', 'occurred_at', '2026-12-17T04:30:00Z'))->'results'->0->>'reason'), 'shift_open', 'a second open shift is rejected');
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000001', '83000000-0000-4000-8000-000000000021', 'attendance_clock_out', '33000000-0000-4000-8000-000000000002', jsonb_build_object('employee_id', '43000000-0000-4000-8000-000000000002', 'occurred_at', '2026-12-17T05:00:00Z'))->'results'->0->>'status'), 'applied', 'the rejected second clock-in can be retried as a clock-out');
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000001', '83000000-0000-4000-8000-000000000022', 'attendance_clock_in', '33000000-0000-4000-8000-000000000002', jsonb_build_object('employee_id', '43000000-0000-4000-8000-000000000005', 'occurred_at', '2026-12-17T06:00:00Z'))->'results'->0->>'reason'), 'actor_mismatch', 'an employee cannot clock someone else in');
reset role;
select is((select count(*) from public.attendance_events where id = '83000000-0000-4000-8000-000000000022'), 0::bigint, 'the rejected cross-employee clock-in is not stored');
set local role authenticated;
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000001', '83000000-0000-4000-8000-000000000022', 'attendance_clock_in', '33000000-0000-4000-8000-000000000002', jsonb_build_object('employee_id', '43000000-0000-4000-8000-000000000002', 'occurred_at', '2026-12-17T06:00:00Z'))->'results'->0->>'status'), 'applied', 'the same sequence can be retried for the actor');
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000001', '83000000-0000-4000-8000-000000000023', 'attendance_clock_out', '33000000-0000-4000-8000-000000000002', jsonb_build_object('employee_id', '43000000-0000-4000-8000-000000000002', 'occurred_at', '2026-12-17T05:30:00Z'))->'results'->0->>'reason'), 'backward_time', 'an event cannot precede that employee''s latest original event');

-- Stock on the second device. The attendance head stays rejected and does not block this device.
select pg_temp.use_sub('23000000-0000-4000-8000-000000000006');
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000002', '83000000-0000-4000-8000-000000000101', 'stock_receipt', '33000000-0000-4000-8000-000000000002', jsonb_build_object('product_id', '63000000-0000-4000-8000-000000000004', 'quantity', 3, 'note', 'before count'))->'results'->0->>'status'), 'applied', 'a receipt before the first count is history');
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000002', '83000000-0000-4000-8000-000000000102', 'stock_reversal', '33000000-0000-4000-8000-000000000003', jsonb_build_object('original_event_id', '83000000-0000-4000-8000-000000000101'))->'results'->0->>'status'), 'applied', 'one history movement can be reversed without a movement list');
reset role;
select is((select quantity from public.stock_balances where product_id = '63000000-0000-4000-8000-000000000004'), null, 'reversing history does not create a quantity');
select is((select count(*) from public.stock_reversals reversals join public.stock_movements movements on movements.id = reversals.original_movement_id where movements.event_id = '83000000-0000-4000-8000-000000000101'), 1::bigint, 'the history reversal records the movement');
select is((select quantity from public.stock_movements where event_id = '83000000-0000-4000-8000-000000000101'), 3::bigint, 'the original history movement stays unchanged');
set local role authenticated;

select is((pg_temp.push_device('53000000-0000-4000-8000-000000000002', '83000000-0000-4000-8000-000000000103', 'stock_opening', '33000000-0000-4000-8000-000000000002', jsonb_build_object('product_id', '63000000-0000-4000-8000-000000000010', 'counted', 2, 'confirm_zero', false))->'results'->0->>'status'), 'applied', 'the expiry product is counted');
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000002', '83000000-0000-4000-8000-000000000104', 'stock_receipt', '33000000-0000-4000-8000-000000000002', jsonb_build_object('product_id', '63000000-0000-4000-8000-000000000010', 'quantity', 2, 'expires_on', '2027-03-01', 'note', 'dated'))->'results'->0->>'status'), 'applied', 'the dated receipt is stored on its batch');
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000002', '83000000-0000-4000-8000-000000000105', 'stock_reversal', '33000000-0000-4000-8000-000000000003', jsonb_build_object('original_event_id', '83000000-0000-4000-8000-000000000104'))->'results'->0->>'status'), 'applied', 'the dated receipt is reversed from its own batch');
reset role;
select is((select quantity from public.stock_balances where product_id = '63000000-0000-4000-8000-000000000010'), 2::bigint, 'the reversal restores the counted quantity');
select is((select expires_on from public.stock_batches where product_id = '63000000-0000-4000-8000-000000000010' and expires_on is not null), '2027-03-01'::date, 'the batch expiry stays on the original batch');
select is((
  select reversals.reversal_movement_id is distinct from reversals.original_movement_id
  from public.stock_reversals reversals
  join public.stock_movements originals on originals.id = reversals.original_movement_id
  where originals.event_id = '83000000-0000-4000-8000-000000000104'
), true, 'the reversal is a new movement');
select is((
  select movements.batch_id = originals.batch_id and movements.direction = 'out' and movements.quantity = originals.quantity
  from public.stock_reversals reversals
  join public.stock_movements originals on originals.id = reversals.original_movement_id
  join public.stock_movements movements on movements.id = reversals.reversal_movement_id
  where originals.event_id = '83000000-0000-4000-8000-000000000104'
), true, 'the reversal keeps the original batch, quantity, and opposite direction');
set local role authenticated;

select is((pg_temp.push_device('53000000-0000-4000-8000-000000000002', '83000000-0000-4000-8000-000000000106', 'stock_opening', '33000000-0000-4000-8000-000000000002', jsonb_build_object('product_id', '63000000-0000-4000-8000-000000000001', 'counted', 10, 'confirm_zero', false))->'results'->0->>'status'), 'applied', 'the count product is opened at 10');
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000002', '83000000-0000-4000-8000-000000000107', 'stock_count_adjustment', '33000000-0000-4000-8000-000000000002', jsonb_build_object('product_id', '63000000-0000-4000-8000-000000000001', 'counted', 10, 'inventory_revision', 1))->'results'->0->>'status'), 'applied', 'a matching count is accepted');
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000002', '83000000-0000-4000-8000-000000000108', 'stock_count_adjustment', '33000000-0000-4000-8000-000000000002', jsonb_build_object('product_id', '63000000-0000-4000-8000-000000000001', 'counted', 7, 'inventory_revision', 1))->'results'->0->>'status'), 'applied', 'a staff difference is stored as pending');
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000002', '83000000-0000-4000-8000-000000000109', 'stock_opening', '33000000-0000-4000-8000-000000000002', jsonb_build_object('product_id', '63000000-0000-4000-8000-000000000002', 'counted', 8, 'confirm_zero', false))->'results'->0->>'status'), 'applied', 'the reject product is opened');
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000002', '83000000-0000-4000-8000-000000000110', 'stock_count_adjustment', '33000000-0000-4000-8000-000000000002', jsonb_build_object('product_id', '63000000-0000-4000-8000-000000000002', 'counted', 3, 'inventory_revision', 1))->'results'->0->>'status'), 'applied', 'the reject product has a pending count');
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000002', '83000000-0000-4000-8000-000000000111', 'stock_opening', '33000000-0000-4000-8000-000000000002', jsonb_build_object('product_id', '63000000-0000-4000-8000-000000000003', 'counted', 4, 'confirm_zero', false))->'results'->0->>'status'), 'applied', 'the stale product is opened');
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000002', '83000000-0000-4000-8000-000000000112', 'stock_count_adjustment', '33000000-0000-4000-8000-000000000002', jsonb_build_object('product_id', '63000000-0000-4000-8000-000000000003', 'counted', 1, 'inventory_revision', 1))->'results'->0->>'status'), 'applied', 'the stale product has a pending count');
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000002', '83000000-0000-4000-8000-000000000113', 'stock_receipt', '33000000-0000-4000-8000-000000000002', jsonb_build_object('product_id', '63000000-0000-4000-8000-000000000003', 'quantity', 2, 'note', 'later'))->'results'->0->>'status'), 'applied', 'a later receipt changes the stale product');
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000002', '83000000-0000-4000-8000-000000000114', 'stock_damage', '33000000-0000-4000-8000-000000000002', jsonb_build_object('product_id', '63000000-0000-4000-8000-000000000003', 'quantity', 2, 'note', 'removed'))->'results'->0->>'status'), 'applied', 'a later removal changes the stale product again');

select pg_temp.use_sub('23000000-0000-4000-8000-000000000003');
select is((select quantity from public.stock_balances where product_id = '63000000-0000-4000-8000-000000000001'), 10::bigint, 'the pending difference has not changed quantity yet');
select is(
  (public.admin_decide_count((select id from public.count_submissions where product_id = '63000000-0000-4000-8000-000000000001' and status = 'pending'), true, null, null)->>'ok')::boolean,
  true,
  'the administrator approves the pending submission'
);
select is((select quantity from public.stock_balances where product_id = '63000000-0000-4000-8000-000000000001'), 7::bigint, 'approval applies the counted quantity once');
select is((select status from public.count_submissions where origin_event_id = '83000000-0000-4000-8000-000000000108'), 'approved', 'the original submission is approved');
select is((select reviewer_profile_id from public.count_submissions where origin_event_id = '83000000-0000-4000-8000-000000000108'), '33000000-0000-4000-8000-000000000003'::uuid, 'the reviewer is stored');
select is((select submitter_profile_id from public.count_submissions where origin_event_id = '83000000-0000-4000-8000-000000000108'), '33000000-0000-4000-8000-000000000002'::uuid, 'the submitter is stored');
select ok((select decided_at is not null from public.count_submissions where origin_event_id = '83000000-0000-4000-8000-000000000108'), 'the decision time is stored');
select is(
  (public.admin_decide_count((select id from public.count_submissions where origin_event_id = '83000000-0000-4000-8000-000000000108'), true, null, null)->>'error'),
  'already_decided',
  'approving the same submission again does nothing'
);
select is((select quantity from public.stock_balances where product_id = '63000000-0000-4000-8000-000000000001'), 7::bigint, 'the duplicate approval does not change quantity');
select is(
  (public.admin_decide_count((select id from public.count_submissions where product_id = '63000000-0000-4000-8000-000000000002' and status = 'pending'), false, null, 'Count was misread')->>'ok')::boolean,
  true,
  'rejection resolves the submission'
);
select is((select quantity from public.stock_balances where product_id = '63000000-0000-4000-8000-000000000002'), 8::bigint, 'rejection does not change quantity');
select is((select status from public.count_submissions where origin_event_id = '83000000-0000-4000-8000-000000000110'), 'rejected', 'the rejected submission is marked');
select is((select decision_reason from public.count_submissions where origin_event_id = '83000000-0000-4000-8000-000000000110'), 'Count was misread', 'the rejection reason is kept');
select is(
  (public.admin_decide_count((select id from public.count_submissions where product_id = '63000000-0000-4000-8000-000000000003' and status = 'pending'), true, null, null)->>'error'),
  'stale_revision',
  'a count made before a later receipt and removal cannot be approved'
);
select is((select quantity from public.stock_balances where product_id = '63000000-0000-4000-8000-000000000003'), 4::bigint, 'the stale approval leaves the quantity alone');
select is((select status from public.count_submissions where origin_event_id = '83000000-0000-4000-8000-000000000112'), 'pending', 'the stale submission stays pending');
select pg_temp.use_sub('23000000-0000-4000-8000-000000000006');

select is((pg_temp.push_device('53000000-0000-4000-8000-000000000002', '83000000-0000-4000-8000-000000000115', 'stock_opening', '33000000-0000-4000-8000-000000000002', jsonb_build_object('product_id', '63000000-0000-4000-8000-000000000005', 'counted', 5, 'confirm_zero', false))->'results'->0->>'status'), 'applied', 'line A is opened');
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000002', '83000000-0000-4000-8000-000000000116', 'stock_opening', '33000000-0000-4000-8000-000000000002', jsonb_build_object('product_id', '63000000-0000-4000-8000-000000000006', 'counted', 5, 'confirm_zero', false))->'results'->0->>'status'), 'applied', 'line B is opened');
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000002', '83000000-0000-4000-8000-000000000117', 'stock_receipt', '33000000-0000-4000-8000-000000000002', jsonb_build_object('lines', jsonb_build_array(jsonb_build_object('product_id', '63000000-0000-4000-8000-000000000005', 'quantity', 4, 'expires_on', '2027-06-01', 'note', 'A'), jsonb_build_object('product_id', '63000000-0000-4000-8000-000000000006', 'quantity', 4, 'note', 'B'))))->'results'->0->>'status'), 'applied', 'a two-line receipt is one event');
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000002', '83000000-0000-4000-8000-000000000118', 'stock_reversal', '33000000-0000-4000-8000-000000000003', jsonb_build_object('original_event_id', '83000000-0000-4000-8000-000000000117'))->'results'->0->>'reason'), 'ambiguous_reversal', 'a multi-line event is not reversed by picking the first movement');
reset role;
select is((select quantity from public.stock_balances where product_id = '63000000-0000-4000-8000-000000000005'), 9::bigint, 'the ambiguous reversal leaves line A unchanged');
select is((select quantity from public.stock_balances where product_id = '63000000-0000-4000-8000-000000000006'), 9::bigint, 'the ambiguous reversal leaves line B unchanged');
select is((select count(*) from public.stock_reversals reversals join public.stock_movements movements on movements.id = reversals.original_movement_id where movements.event_id = '83000000-0000-4000-8000-000000000117'), 0::bigint, 'the ambiguous reversal writes no link');
set local role authenticated;
select pg_temp.use_sub('23000000-0000-4000-8000-000000000003');
select is((public.admin_void_sequence('53000000-0000-4000-8000-000000000002', 1, (select device_seq from public.sync_rejections where event_id = '83000000-0000-4000-8000-000000000118'), 'Ambiguous reversal will not be sent')->>'ok')::boolean, true, 'the ambiguous head can be voided');
select pg_temp.use_sub('23000000-0000-4000-8000-000000000006');
reset role;
insert into phase21_ref (label, id)
select 'line-b-batch', id from public.stock_batches
where product_id = '63000000-0000-4000-8000-000000000006' and quantity = 4
order by received_at desc limit 1;
set local role authenticated;
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000002', '83000000-0000-4000-8000-000000000119', 'stock_damage', '33000000-0000-4000-8000-000000000002', jsonb_build_object('product_id', '63000000-0000-4000-8000-000000000006', 'quantity', 4, 'batch_id', (select id from phase21_ref where label = 'line-b-batch'), 'note', 'cleared'))->'results'->0->>'status'), 'applied', 'line B''s receipt batch is removed');
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000002', '83000000-0000-4000-8000-000000000120', 'stock_reversal', '33000000-0000-4000-8000-000000000003', jsonb_build_object('original_event_id', '83000000-0000-4000-8000-000000000117', 'complete', true))->'results'->0->>'reason'), 'batch_cannot_absorb', 'one line that cannot be reversed rolls the whole reversal back');
reset role;
select is((select quantity from public.stock_balances where product_id = '63000000-0000-4000-8000-000000000005'), 9::bigint, 'the failed complete reversal does not change line A');
select is((select quantity from public.stock_balances where product_id = '63000000-0000-4000-8000-000000000006'), 5::bigint, 'the failed complete reversal does not change line B');
select is((select count(*) from public.stock_reversals reversals join public.stock_movements movements on movements.id = reversals.original_movement_id where movements.event_id = '83000000-0000-4000-8000-000000000117'), 0::bigint, 'the failed complete reversal writes no link');
set local role authenticated;
select pg_temp.use_sub('23000000-0000-4000-8000-000000000003');
select is((public.admin_void_sequence('53000000-0000-4000-8000-000000000002', 1, (select device_seq from public.sync_rejections where event_id = '83000000-0000-4000-8000-000000000120'), 'Insufficient reversal voided')->>'ok')::boolean, true, 'the failed reversal head is voided');
select pg_temp.use_sub('23000000-0000-4000-8000-000000000006');

select is((pg_temp.push_device('53000000-0000-4000-8000-000000000002', '83000000-0000-4000-8000-000000000121', 'stock_receipt', '33000000-0000-4000-8000-000000000002', jsonb_build_object('lines', jsonb_build_array(jsonb_build_object('product_id', '63000000-0000-4000-8000-000000000005', 'quantity', 1, 'note', 'A2'), jsonb_build_object('product_id', '63000000-0000-4000-8000-000000000006', 'quantity', 1, 'note', 'B2'))))->'results'->0->>'status'), 'applied', 'a second two-line receipt is stored');
reset role;
insert into phase21_ref (label, id)
select 'partial-move', id from public.stock_movements
where event_id = '83000000-0000-4000-8000-000000000121' and product_id = '63000000-0000-4000-8000-000000000005';
set local role authenticated;
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000002', '83000000-0000-4000-8000-000000000122', 'stock_reversal', '33000000-0000-4000-8000-000000000003', jsonb_build_object('original_event_id', '83000000-0000-4000-8000-000000000121', 'movement_ids', jsonb_build_array((select id from phase21_ref where label = 'partial-move'))))->'results'->0->>'status'), 'applied', 'an explicit movement list reverses only that line');
select is((public.sync_push(jsonb_build_array(pg_temp.ev(
  '83000000-0000-4000-8000-000000000122',
  pg_temp.event_seq('83000000-0000-4000-8000-000000000122'),
  'stock_reversal', '33000000-0000-4000-8000-000000000003', '53000000-0000-4000-8000-000000000002',
  jsonb_build_object('original_event_id', '83000000-0000-4000-8000-000000000121', 'movement_ids', jsonb_build_array((select id from phase21_ref where label = 'partial-move')))
)))->'results'->0->>'status'), 'duplicate', 'delivering the same reversal again is harmless');
reset role;
select is((select quantity from public.stock_balances where product_id = '63000000-0000-4000-8000-000000000005'), 9::bigint, 'only the named line was reversed');
select is((select quantity from public.stock_balances where product_id = '63000000-0000-4000-8000-000000000006'), 6::bigint, 'the other line of that event stays received');
select is((select count(*) from public.stock_reversals where original_movement_id = (select id from phase21_ref where label = 'partial-move')), 1::bigint, 'the movement has one reversal relationship');
set local role authenticated;
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000002', '83000000-0000-4000-8000-000000000123', 'stock_reversal', '33000000-0000-4000-8000-000000000003', jsonb_build_object('original_event_id', '83000000-0000-4000-8000-000000000121', 'movement_ids', jsonb_build_array((select id from phase21_ref where label = 'partial-move'))))->'results'->0->>'reason'), 'already_reversed', 'a different event id cannot reverse the same movement');
reset role;
select is((select quantity from public.stock_balances where product_id = '63000000-0000-4000-8000-000000000005'), 9::bigint, 'the repeated reversal does not change quantity');
select is((select count(*) from public.stock_reversals where original_movement_id = (select id from phase21_ref where label = 'partial-move')), 1::bigint, 'the reversal relationship stays unique');
set local role authenticated;
select pg_temp.use_sub('23000000-0000-4000-8000-000000000007');

select is((pg_temp.push_device('53000000-0000-4000-8000-000000000003', '83000000-0000-4000-8000-000000000201', 'stock_opening', '33000000-0000-4000-8000-000000000003', jsonb_build_object('product_id', '63000000-0000-4000-8000-000000000009', 'counted', 6, 'confirm_zero', false))->'results'->0->>'status'), 'applied', 'the opening that must not be reversed is counted');
select pg_temp.use_sub('23000000-0000-4000-8000-000000000007');
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000003', '83000000-0000-4000-8000-000000000202', 'stock_reversal', '33000000-0000-4000-8000-000000000003', jsonb_build_object('original_event_id', '83000000-0000-4000-8000-000000000201'))->'results'->0->>'reason'), 'reversal_unsupported', 'an opening balance is corrected by a count, not a reversal');
reset role;
select is((select quantity from public.stock_balances where product_id = '63000000-0000-4000-8000-000000000009'), 6::bigint, 'the rejected opening reversal leaves the count');
select pg_temp.use_sub('23000000-0000-4000-8000-000000000003');
select is((public.admin_void_sequence('53000000-0000-4000-8000-000000000003', 1, (select device_seq from public.sync_rejections where event_id = '83000000-0000-4000-8000-000000000202'), 'Opening reversal voided')->>'ok')::boolean, true, 'the opening reversal is voided with its payload hash');
set local role authenticated;
select pg_temp.use_sub('23000000-0000-4000-8000-000000000007');
select throws_ok(
  format(
    $$select public.sync_push(jsonb_build_array(pg_temp.ev(
      '83000000-0000-4000-8000-000000000299', %s, 'stock_receipt', '33000000-0000-4000-8000-000000000002', '53000000-0000-4000-8000-000000000003',
      jsonb_build_object('product_id', '63000000-0000-4000-8000-000000000009', 'quantity', 1, 'note', 'other')
    )))$$,
    pg_temp.void_seq('83000000-0000-4000-8000-000000000202')
  ),
  'P0001', 'sequence_conflict', 'a voided sequence rejects a different event'
);
select is((public.sync_push(jsonb_build_array(pg_temp.ev(
  '83000000-0000-4000-8000-000000000202',
  pg_temp.void_seq('83000000-0000-4000-8000-000000000202'),
  'stock_reversal', '33000000-0000-4000-8000-000000000003', '53000000-0000-4000-8000-000000000003',
  jsonb_build_object('original_event_id', '83000000-0000-4000-8000-000000000201')
)))->'results'->0->>'status'), 'voided', 'the matching voided event and hash are acknowledged');

select is((public.sync_push(jsonb_build_array(jsonb_build_object(
  'event_id', '83000000-0000-4000-8000-000000000203',
  'generation', 1,
  'device_seq', pg_temp.next_seq('53000000-0000-4000-8000-000000000003'),
  'payload_version', 1, 'schema_version', 1,
  'type', 'stock_receipt', 'actor_profile_id', '33000000-0000-4000-8000-000000000002',
  'device_id', '53000000-0000-4000-8000-000000000003',
  'payload', jsonb_build_object('product_id', '63000000-0000-4000-8000-000000000009', 'quantity', 1, 'note', 'missing clock')
)))->'results'->0->>'reason'), 'invalid_event', 'an event without an origin timestamp is rejected');
select pg_temp.use_sub('23000000-0000-4000-8000-000000000003');
select is((public.admin_void_sequence('53000000-0000-4000-8000-000000000003', 1, (select device_seq from public.sync_rejections where event_id = '83000000-0000-4000-8000-000000000203'), 'Missing timestamp voided')->>'ok')::boolean, true, 'the missing timestamp head is voided');
select pg_temp.use_sub('23000000-0000-4000-8000-000000000007');
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000003', '83000000-0000-4000-8000-000000000204', 'stock_receipt', '33000000-0000-4000-8000-000000000002', jsonb_build_object('lines', '[]'::jsonb))->'results'->0->>'reason'), 'empty_receipt', 'an empty receipt is rejected');
select pg_temp.use_sub('23000000-0000-4000-8000-000000000003');
select is((public.admin_void_sequence('53000000-0000-4000-8000-000000000003', 1, (select device_seq from public.sync_rejections where event_id = '83000000-0000-4000-8000-000000000204'), 'Empty receipt voided')->>'ok')::boolean, true, 'the empty receipt head is voided');

select pg_temp.use_sub('23000000-0000-4000-8000-000000000003');
select is((public.admin_void_sequence('53000000-0000-4000-8000-000000000002', 1, (select device_seq from public.sync_rejections where event_id = '83000000-0000-4000-8000-000000000123'), 'Repeated reversal voided')->>'ok')::boolean, true, 'the repeated reversal head is voided');
select pg_temp.use_sub('23000000-0000-4000-8000-000000000006');
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000002', '83000000-0000-4000-8000-000000000124', 'stock_opening', '33000000-0000-4000-8000-000000000002', jsonb_build_object('product_id', '63000000-0000-4000-8000-000000000007', 'counted', 5, 'confirm_zero', false))->'results'->0->>'status'), 'applied', 'the blocked product is counted');
reset role;
select set_config('app.stock_write', 'on', true);
update public.stock_batches set blocked = true where product_id = '63000000-0000-4000-8000-000000000007';
insert into phase21_ref (label, id)
select 'blocked-batch', id from public.stock_batches where product_id = '63000000-0000-4000-8000-000000000007';
select set_config('app.stock_write', 'off', true);
set local role authenticated;
select pg_temp.use_sub('23000000-0000-4000-8000-000000000007');
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000003', '83000000-0000-4000-8000-000000000205', 'stock_damage', '33000000-0000-4000-8000-000000000002', jsonb_build_object('product_id', '63000000-0000-4000-8000-000000000007', 'quantity', 1, 'batch_id', (select id from phase21_ref where label = 'blocked-batch'), 'note', 'damage'))->'results'->0->>'reason'), 'blocked_batch', 'ordinary damage cannot use a blocked batch');
select pg_temp.use_sub('23000000-0000-4000-8000-000000000003');
select is((public.admin_void_sequence('53000000-0000-4000-8000-000000000003', 1, (select device_seq from public.sync_rejections where event_id = '83000000-0000-4000-8000-000000000205'), 'Blocked damage voided')->>'ok')::boolean, true, 'the blocked damage head is voided');
select pg_temp.use_sub('23000000-0000-4000-8000-000000000006');
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000002', '83000000-0000-4000-8000-000000000125', 'stock_spoilage', '33000000-0000-4000-8000-000000000002', jsonb_build_object('product_id', '63000000-0000-4000-8000-000000000007', 'quantity', 1, 'batch_id', (select id from phase21_ref where label = 'blocked-batch'), 'note', 'spoilage'))->'results'->0->>'status'), 'applied', 'spoilage may use the blocked batch');

select is((pg_temp.push_device('53000000-0000-4000-8000-000000000002', '83000000-0000-4000-8000-000000000126', 'stock_opening', '33000000-0000-4000-8000-000000000002', jsonb_build_object('product_id', '63000000-0000-4000-8000-000000000008', 'counted', 5, 'confirm_zero', false))->'results'->0->>'status'), 'applied', 'the expired product is counted');
reset role;
select set_config('app.stock_write', 'on', true);
update public.stock_batches set expires_on = '2000-01-01' where product_id = '63000000-0000-4000-8000-000000000008';
insert into phase21_ref (label, id)
select 'expired-batch', id from public.stock_batches where product_id = '63000000-0000-4000-8000-000000000008';
select set_config('app.stock_write', 'off', true);
set local role authenticated;
select pg_temp.use_sub('23000000-0000-4000-8000-000000000007');
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000003', '83000000-0000-4000-8000-000000000206', 'stock_damage', '33000000-0000-4000-8000-000000000002', jsonb_build_object('product_id', '63000000-0000-4000-8000-000000000008', 'quantity', 1, 'batch_id', (select id from phase21_ref where label = 'expired-batch'), 'note', 'damage'))->'results'->0->>'reason'), 'expired_batch', 'ordinary damage cannot use an expired batch');
select pg_temp.use_sub('23000000-0000-4000-8000-000000000003');
select is((public.admin_void_sequence('53000000-0000-4000-8000-000000000003', 1, (select device_seq from public.sync_rejections where event_id = '83000000-0000-4000-8000-000000000206'), 'Expired damage voided')->>'ok')::boolean, true, 'the expired damage head is voided');
select pg_temp.use_sub('23000000-0000-4000-8000-000000000006');
select is((pg_temp.push_device('53000000-0000-4000-8000-000000000002', '83000000-0000-4000-8000-000000000127', 'stock_spoilage', '33000000-0000-4000-8000-000000000002', jsonb_build_object('product_id', '63000000-0000-4000-8000-000000000008', 'quantity', 1, 'batch_id', (select id from phase21_ref where label = 'expired-batch'), 'note', 'spoilage'))->'results'->0->>'status'), 'applied', 'spoilage may use the expired batch');

-- Commands use the admin session and a pull from device 3.
select pg_temp.use_sub('23000000-0000-4000-8000-000000000003');
insert into phase21_ref (label, id)
select 'created', (public.admin_create_product('Command biscuit', 'Pantry', null, 2500, false, 'piece')->>'id')::uuid;
select pg_temp.use_sub('23000000-0000-4000-8000-000000000007');
select is((
  select (product->>'cursor')::bigint < (price->>'cursor')::bigint
  from jsonb_array_elements(public.sync_pull(0)->'commands') product
  join jsonb_array_elements(public.sync_pull(0)->'commands') price
    on price->'payload'->>'product_id' = product->'payload'->>'product_id'
   and price->>'command_type' = 'price_change'
   and product->>'command_type' = 'product_upsert'
  where product->'payload'->>'product_id' = (select id::text from phase21_ref where label = 'created')
), true, 'the product command precedes its price command');
select is((
  select product->'payload'->>'representation'
  from jsonb_array_elements(public.sync_pull(0)->'commands') product
  where product->>'command_type' = 'product_upsert'
    and product->'payload'->>'product_id' = (select id::text from phase21_ref where label = 'created')
), 'complete_record', 'a product command is a complete non-price record');
select ok((
  select not (product->'payload' ? 'new_centavos') and product ? 'base_version' and product ? 'payload_version' and product ? 'created_at'
  from jsonb_array_elements(public.sync_pull(0)->'commands') product
  where product->>'command_type' = 'product_upsert'
    and product->'payload'->>'product_id' = (select id::text from phase21_ref where label = 'created')
), 'sync_pull returns the command metadata and the product snapshot has no price');
select is((
  select price->'payload'->>'pos_task_id' = price->'payload'->>'event_id'
     and price->>'base_version' = '1'
     and price->'payload'->>'record_version' = '2'
     and price->'payload'->>'operation_id' = product->'payload'->>'operation_id'
  from jsonb_array_elements(public.sync_pull(0)->'commands') product
  join jsonb_array_elements(public.sync_pull(0)->'commands') price
    on price->'payload'->>'operation_id' = product->'payload'->>'operation_id'
   and price->>'command_type' = 'price_change'
  where product->'payload'->>'product_id' = (select id::text from phase21_ref where label = 'created')
    and product->>'command_type' = 'product_upsert'
), true, 'the price patch follows the product version and keeps the POS task id');
reset role;
select is((
  select tasks.id = tasks.price_event_id and tasks.price_event_id = history.event_id
  from public.pos_update_tasks tasks
  join public.price_history history on history.event_id = tasks.price_event_id
  where tasks.product_id = (select id from phase21_ref where label = 'created')
), true, 'the cloud POS task uses the price event id');
set local role authenticated;
select pg_temp.use_sub('23000000-0000-4000-8000-000000000003');
select is((public.admin_save_product((select id from phase21_ref where label = 'created'), 'Command biscuit revised', 'Pantry', null, 2, 3000, false)->>'ok')::boolean, true, 'a later name and price edit is one transaction');
select pg_temp.use_sub('23000000-0000-4000-8000-000000000007');
select is((
  select count(*) = 1 and bool_and(
    product->>'base_version' = '2' and product->'payload'->>'record_version' = '3'
    and price->>'base_version' = '3' and price->'payload'->>'record_version' = '4'
    and (product->>'cursor')::bigint < (price->>'cursor')::bigint
  )
  from jsonb_array_elements(public.sync_pull(0)->'commands') product
  join jsonb_array_elements(public.sync_pull(0)->'commands') price
    on price->'payload'->>'operation_id' = product->'payload'->>'operation_id'
   and price->>'command_type' = 'price_change'
  where product->>'command_type' = 'product_upsert'
    and product->'payload'->>'name' = 'Command biscuit revised'
), true, 'the combined edit bumps the version once for the product and once for the price');

reset role;
insert into public.products (id, status, name, source_label, base_unit, location_id, review_note)
values ('63000000-0000-4000-8000-000000000011', 'draft', 'Draft biscuit', 'Draft biscuit', 'piece', '10000000-0000-4000-8000-000000000001', 'Check the label');
set local role authenticated;
select pg_temp.use_sub('23000000-0000-4000-8000-000000000003');
select is((public.admin_approve_draft('63000000-0000-4000-8000-000000000011')->>'ok')::boolean, true, 'draft approval publishes the product');
select is((public.admin_edit_employee('33000000-0000-4000-8000-000000000002', 'Renamed cashier')->>'ok')::boolean, true, 'an employee update is saved');
select pg_temp.use_sub('23000000-0000-4000-8000-000000000007');
select is((
  select payload->>'representation' = 'complete_record' and payload->>'status' = 'active' and payload->>'name' = 'Draft biscuit'
     and payload->>'review_note' = 'Check the label' and payload->>'source_label' = 'Draft biscuit' and payload ? 'sku' and payload ? 'record_version'
  from jsonb_array_elements(public.sync_pull(0)->'commands') command
  cross join lateral (select command->'payload' as payload) extra
  where command->>'command_type' = 'product_upsert' and payload->>'product_id' = '63000000-0000-4000-8000-000000000011'
), true, 'draft approval sends a complete product snapshot');
select is((
  select payload->>'representation' = 'complete_record' and payload->>'display_name' = 'Renamed cashier'
     and payload->>'role' = 'staff' and payload->>'employee_id' = '43000000-0000-4000-8000-000000000002'
     and payload ? 'credential_epoch' and payload ? 'record_version'
  from jsonb_array_elements(public.sync_pull(0)->'commands') command
  cross join lateral (select command->'payload' as payload) extra
  where command->>'command_type' = 'employee_upsert' and payload->>'profile_id' = '33000000-0000-4000-8000-000000000002'
), true, 'an employee command is a complete record');
select is((
  select payload ? 'employee_id' and payload ? 'clock_in' and payload ? 'clock_out' and payload ? 'previous_clock_in'
     and payload ? 'breaks' and payload ? 'record_version' and payload ? 'base_version' and payload->>'reason' = 'Closed by admin'
  from jsonb_array_elements(public.sync_pull(0)->'commands') command
  cross join lateral (select command->'payload' as payload) extra
  where command->>'command_type' = 'attendance_correction'
), true, 'the attendance command carries the clocks, breaks, employee, and version');

select * from finish();
rollback;
