begin;

select no_plan();

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
) values
  ('00000000-0000-4000-8000-000000000000', '5a200000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'phase5a-device@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '5a200000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'phase5a-admin@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '5a200000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'phase5a-staff@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '5a200000-0000-4000-8000-000000000004', 'authenticated', 'authenticated', 'phase5a-admin-two@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '5a200000-0000-4000-8000-000000000005', 'authenticated', 'authenticated', 'phase5a-device-two@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '');

insert into public.profiles (id, auth_user_id, role, display_name) values
  ('5a300000-0000-4000-8000-000000000002', '5a200000-0000-4000-8000-000000000002', 'admin', 'Phase 5A owner'),
  ('5a300000-0000-4000-8000-000000000003', '5a200000-0000-4000-8000-000000000003', 'staff', 'Phase 5A cashier'),
  ('5a300000-0000-4000-8000-000000000004', '5a200000-0000-4000-8000-000000000004', 'admin', 'Phase 5A second owner');
insert into public.kiosk_devices (id, auth_user_id, label, device_class, activation_state, origin_enabled) values
  ('5a100000-0000-4000-8000-000000000001', '5a200000-0000-4000-8000-000000000001', 'Phase 5A kiosk', 'windows_kiosk', 'active', true),
  ('5a100000-0000-4000-8000-000000000002', '5a200000-0000-4000-8000-000000000005', 'Phase 5A second kiosk', 'windows_kiosk', 'active', true);

select set_config('app.stock_write', 'on', true);
insert into public.products (id, sku, status, name, source_label, base_unit, location_id, record_version)
select '5a400000-0000-4000-8000-000000000001', 'SYL-00881', 'active', 'Review crackers', 'Review crackers', 'piece', id, 1
from public.locations where is_default;
insert into public.products (id, sku, status, name, source_label, base_unit, location_id, record_version)
select '5a400000-0000-4000-8000-000000000002', 'SYL-00882', 'active', 'Review water', 'Review water', 'piece', id, 1
from public.locations where is_default;
insert into public.stock_balances (product_id, quantity, has_baseline)
values ('5a400000-0000-4000-8000-000000000001', null, false);
select set_config('app.stock_write', 'off', true);

insert into public.import_jobs (id, source_name, file_hash) values
  ('5a500000-0000-4000-8000-000000000001', 'Shelf', 'phase5a-file');
insert into public.import_rows (id, job_id, row_number, raw) values
  ('5a600000-0000-4000-8000-000000000001', '5a500000-0000-4000-8000-000000000001', 1, '{"source_name":"Shelf","source_key":"code:CRACKERS","import_type":"catalog","original_name":"Crackers"}'::jsonb),
  ('5a600000-0000-4000-8000-000000000002', '5a500000-0000-4000-8000-000000000001', 2, '{"source_name":"Shelf","source_key":"code:WATER","import_type":"catalog","original_name":"Water"}'::jsonb),
  ('5a600000-0000-4000-8000-000000000003', '5a500000-0000-4000-8000-000000000001', 3, '{"source_name":"Shelf","source_key":"code:STALE","import_type":"catalog","original_name":"Stale"}'::jsonb);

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

create function pg_temp.use_sub(p_sub text) returns void language plpgsql as $$
declare
  sid uuid;
begin
  sid := pg_temp.ensure_session(p_sub::uuid);
  perform set_config('request.jwt.claim.sub', p_sub, true);
  perform set_config('request.jwt.claims', json_build_object('sub', p_sub, 'role', 'authenticated', 'session_id', sid)::text, true);
end;
$$;

create function pg_temp.ev(p_id uuid, p_seq bigint, p_device uuid, p_base bigint, p_type text, p_actor uuid, p_payload jsonb)
returns jsonb language sql as $$
  select jsonb_build_object(
    'event_id', p_id, 'generation', 1, 'device_seq', p_seq, 'payload_version', 2, 'schema_version', 1,
    'created_at', '2026-12-19T00:00:00Z', 'type', p_type,
    'actor_profile_id', p_actor, 'device_id', p_device,
    'base_version', p_base, 'payload', p_payload
  );
$$;

select is(
  pg_get_function_identity_arguments('public.admin_void_sequence(uuid,integer,bigint,text)'::regprocedure),
  'p_device_id uuid, p_generation integer, p_seq bigint, p_reason text',
  'the void function accepts device, generation, sequence, and reason'
);

select pg_temp.use_sub('5a200000-0000-4000-8000-000000000002');
set local role authenticated;

select throws_ok(
  $$select public.admin_review_import_row('5a600000-0000-4000-8000-000000000001'::uuid, 'approve', null)$$,
  '42883',
  null,
  'the unversioned review signature cannot be called'
);

select is(
  (public.admin_review_import_row('5a600000-0000-4000-8000-000000000003', 'reject', null, 1)->>'ok')::boolean,
  true,
  'the displayed version rejects a pending row'
);
select is(
  (select review_status || ':' || record_version::text from public.import_rows where id = '5a600000-0000-4000-8000-000000000003'),
  'rejected:2',
  'the rejected row keeps the resulting version'
);
select throws_ok(
  $$select public.admin_review_import_row('5a600000-0000-4000-8000-000000000003', 'approve', null, 1)$$,
  'P0001',
  'version_conflict',
  'a second decision for the same displayed version does not replace the first'
);

select pg_temp.use_sub('5a200000-0000-4000-8000-000000000001');
create temp table phase5a_push (result jsonb);
insert into phase5a_push
select public.sync_push(jsonb_build_array(
  pg_temp.ev('5a700000-0000-4000-8000-000000000001', 1, '5a100000-0000-4000-8000-000000000001', 1, 'import_row_reviewed', '5a300000-0000-4000-8000-000000000002',
    jsonb_build_object('row_id', '5a600000-0000-4000-8000-000000000001', 'job_id', '5a500000-0000-4000-8000-000000000001', 'action', 'link', 'product_id', '5a400000-0000-4000-8000-000000000001', 'record_version', 2)),
  pg_temp.ev('5a700000-0000-4000-8000-000000000002', 2, '5a100000-0000-4000-8000-000000000001', null, 'stock_receipt', '5a300000-0000-4000-8000-000000000002',
    jsonb_build_object('product_id', '5a400000-0000-4000-8000-000000000001', 'quantity', 2, 'note', 'Delivery', 'line_id', '5a800000-0000-4000-8000-000000000001'))
));
select is((select result->'results'->0->>'status' from phase5a_push), 'applied', 'a versioned link applies');
select is((select result->'results'->1->>'status' from phase5a_push), 'applied', 'the following stock event applies in the same push');
select is(
  (public.sync_push(jsonb_build_array(pg_temp.ev(
    '5a700000-0000-4000-8000-000000000002', 2, '5a100000-0000-4000-8000-000000000001', null, 'stock_receipt', '5a300000-0000-4000-8000-000000000002',
    jsonb_build_object('product_id', '5a400000-0000-4000-8000-000000000001', 'quantity', 2, 'note', 'Delivery', 'line_id', '5a800000-0000-4000-8000-000000000001')
  )))->'results'->0->>'status'),
  'duplicate',
  'the same stock event delivered again is a duplicate'
);
select pg_temp.use_sub('5a200000-0000-4000-8000-000000000002');
select is(
  (select review_status || ':' || record_version::text from public.import_rows where id = '5a600000-0000-4000-8000-000000000001'),
  'linked:2',
  'the link stores the canonical status and resulting version'
);
select is(
  (select product_id::text from public.source_mappings where source_name = 'Shelf' and external_kind = 'code' and external_value = 'CRACKERS'),
  '5a400000-0000-4000-8000-000000000001',
  'the link stores the source mapping'
);
select is(
  (select count(*)::int from public.stock_movements where event_id = '5a700000-0000-4000-8000-000000000002'),
  1,
  'the following stock event applies once'
);

select pg_temp.use_sub('5a200000-0000-4000-8000-000000000001');
select is(
  (public.sync_push(jsonb_build_array(pg_temp.ev(
    '5a700000-0000-4000-8000-000000000003', 3, '5a100000-0000-4000-8000-000000000001', 1, 'import_row_reviewed', '5a300000-0000-4000-8000-000000000002',
    jsonb_build_object('row_id', '5a600000-0000-4000-8000-000000000001', 'job_id', '5a500000-0000-4000-8000-000000000001', 'action', 'linked', 'product_id', '5a400000-0000-4000-8000-000000000001', 'record_version', 2)
  )))->'results'->0->>'status'),
  'applied',
  'the same link to the same product is idempotent'
);
select pg_temp.use_sub('5a200000-0000-4000-8000-000000000002');
select is(
  (select record_version from public.import_rows where id = '5a600000-0000-4000-8000-000000000001'),
  2::bigint,
  'an identical link does not increment the version'
);
select pg_temp.use_sub('5a200000-0000-4000-8000-000000000004');
select throws_ok(
  $$select public.admin_review_import_row('5a600000-0000-4000-8000-000000000001', 'link', '5a400000-0000-4000-8000-000000000002', 1)$$,
  'P0001',
  'version_conflict',
  'a link to a different product conflicts'
);
select throws_ok(
  $$select public.admin_review_import_row('5a600000-0000-4000-8000-000000000002', 'link', '5a400000-0000-4000-8000-000000000099', 1)$$,
  'P0001',
  'missing_product',
  'a missing target product is rejected'
);
select is(
  (select product_id::text from public.source_mappings where source_name = 'Shelf' and external_kind = 'code' and external_value = 'CRACKERS'),
  '5a400000-0000-4000-8000-000000000001',
  'the contradictory link does not replace the mapping'
);

select is(
  (select review_status from public.import_rows where id = '5a600000-0000-4000-8000-000000000002'),
  'pending',
  'a missing product leaves the row pending'
);

select pg_temp.use_sub('5a200000-0000-4000-8000-000000000005');
select is(
  (public.sync_push(jsonb_build_array(pg_temp.ev(
    '5a700000-0000-4000-8000-000000000006', 1, '5a100000-0000-4000-8000-000000000002', 1, 'import_row_reviewed', '5a300000-0000-4000-8000-000000000003',
    jsonb_build_object('row_id', '5a600000-0000-4000-8000-000000000002', 'job_id', '5a500000-0000-4000-8000-000000000001', 'action', 'reject', 'record_version', 2)
  )))->'results'->0->>'reason'),
  'forbidden_event',
  'staff cannot push an import review'
);

select pg_temp.use_sub('5a200000-0000-4000-8000-000000000001');
select is(
  (public.sync_push(jsonb_build_array(pg_temp.ev(
    '5a700000-0000-4000-8000-000000000007', 4, '5a100000-0000-4000-8000-000000000001', null, 'import_row_reviewed', '5a300000-0000-4000-8000-000000000002',
    jsonb_build_object('row_id', '5a600000-0000-4000-8000-000000000002', 'job_id', '5a500000-0000-4000-8000-000000000001', 'action', 'reject')
  )))->'results'->0->>'reason'),
  'unversioned_import_review',
  'an unversioned historical review is rejected'
);
select pg_temp.use_sub('5a200000-0000-4000-8000-000000000002');
select is(
  (select review_status || ':' || record_version::text from public.import_rows where id = '5a600000-0000-4000-8000-000000000002'),
  'pending:1',
  'an unversioned review does not change the row'
);
select is(
  (select count(*)::int from public.applied_events where event_id = '5a700000-0000-4000-8000-000000000007'),
  0,
  'an unversioned review is not applied'
);

select * from finish();
rollback;
