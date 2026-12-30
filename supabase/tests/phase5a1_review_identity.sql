begin;

select no_plan();

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
) values
  ('00000000-0000-4000-8000-000000000000', '5b200000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'phase5a1-device@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '5b200000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'phase5a1-admin@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '5b200000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'phase5a1-staff@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '');

insert into public.profiles (id, auth_user_id, role, display_name) values
  ('5b300000-0000-4000-8000-000000000002', '5b200000-0000-4000-8000-000000000002', 'admin', 'Phase 5A.1 owner'),
  ('5b300000-0000-4000-8000-000000000003', '5b200000-0000-4000-8000-000000000003', 'staff', 'Phase 5A.1 cashier');
insert into public.kiosk_devices (id, auth_user_id, label, device_class, activation_state, origin_enabled) values
  ('5b100000-0000-4000-8000-000000000001', '5b200000-0000-4000-8000-000000000001', 'Phase 5A.1 kiosk', 'windows_kiosk', 'active', true);

select set_config('app.stock_write', 'on', true);
insert into public.products (id, status, name, source_label, base_unit, location_id, record_version)
select '5b400000-0000-4000-8000-000000000001', 'draft', 'Draft crackers', 'Draft crackers', 'piece', id, 1
from public.locations where is_default;
insert into public.products (id, status, name, source_label, base_unit, location_id, record_version)
select '5b400000-0000-4000-8000-000000000002', 'draft', 'Draft water', 'Draft water', 'piece', id, 1
from public.locations where is_default;
insert into public.products (id, sku, status, name, source_label, base_unit, location_id, record_version)
select '5b400000-0000-4000-8000-000000000003', 'SYL-00891', 'active', 'Unrelated tin', 'Unrelated tin', 'piece', id, 1
from public.locations where is_default;
insert into public.products (id, sku, status, name, source_label, base_unit, location_id, record_version)
select '5b400000-0000-4000-8000-000000000004', 'SYL-00892', 'active', 'Link crackers', 'Link crackers', 'piece', id, 1
from public.locations where is_default;
insert into public.products (id, sku, status, name, source_label, base_unit, location_id, record_version)
select '5b400000-0000-4000-8000-000000000005', 'SYL-00893', 'active', 'Link water', 'Link water', 'piece', id, 1
from public.locations where is_default;
select set_config('app.stock_write', 'off', true);

insert into public.import_jobs (id, source_name, file_hash) values
  ('5b500000-0000-4000-8000-000000000001', 'Shelf', 'phase5a1-file'),
  ('5b500000-0000-4000-8000-000000000002', 'Other', 'phase5a1-other');
insert into public.import_rows (id, job_id, row_number, raw) values
  ('5b600000-0000-4000-8000-000000000001', '5b500000-0000-4000-8000-000000000001', 1, '{"source_name":"Shelf","source_key":"code:DRAFT","import_type":"catalog","original_name":"Crackers","draft_id":"5b400000-0000-4000-8000-000000000001"}'::jsonb),
  ('5b600000-0000-4000-8000-000000000002', '5b500000-0000-4000-8000-000000000001', 2, '{"source_name":"Shelf","source_key":"code:NODRAFT","import_type":"catalog","original_name":"No draft"}'::jsonb),
  ('5b600000-0000-4000-8000-000000000003', '5b500000-0000-4000-8000-000000000001', 3, '{"source_name":"Shelf","source_key":"code:LINK","import_type":"catalog","original_name":"Link"}'::jsonb),
  ('5b600000-0000-4000-8000-000000000004', '5b500000-0000-4000-8000-000000000001', 4, '{"source_name":"Shelf","source_key":"code:REJECT","import_type":"catalog","original_name":"Reject","draft_id":"5b400000-0000-4000-8000-000000000002"}'::jsonb),
  ('5b600000-0000-4000-8000-000000000005', '5b500000-0000-4000-8000-000000000001', 5, '{"source_name":"Shelf","source_key":"code:JOB","import_type":"catalog","original_name":"Job","draft_id":"5b400000-0000-4000-8000-000000000001"}'::jsonb),
  ('5b600000-0000-4000-8000-000000000006', '5b500000-0000-4000-8000-000000000001', 6, '{"source_name":"Shelf","source_key":"code:VERSION","import_type":"catalog","original_name":"Version","draft_id":"5b400000-0000-4000-8000-000000000001"}'::jsonb);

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

select pg_temp.use_sub('5b200000-0000-4000-8000-000000000002');
set local role authenticated;

select is(
  (public.admin_review_import_row('5b600000-0000-4000-8000-000000000001', 'approve', '5b400000-0000-4000-8000-000000000001', 1)->>'ok')::boolean,
  true,
  'the same approval and the same draft applies'
);
select is(
  (select review_status || ':' || record_version::text || ':' || decision_product_id::text from public.import_rows where id = '5b600000-0000-4000-8000-000000000001'),
  'approved:2:5b400000-0000-4000-8000-000000000001',
  'the approval stores the draft identity'
);
select is(
  (public.admin_review_import_row('5b600000-0000-4000-8000-000000000001', 'approve', '5b400000-0000-4000-8000-000000000001', 1)->>'duplicate')::boolean,
  true,
  'the same approval and the same target is a duplicate'
);
select throws_ok(
  $$select public.admin_review_import_row('5b600000-0000-4000-8000-000000000001', 'approve', '5b400000-0000-4000-8000-000000000003', 1)$$,
  'P0001',
  'version_conflict',
  'the same approval for a different target conflicts'
);
select is(
  (select review_status || ':' || decision_product_id::text from public.import_rows where id = '5b600000-0000-4000-8000-000000000001'),
  'approved:5b400000-0000-4000-8000-000000000001',
  'a contradictory approval does not rewrite the stored target'
);

select throws_ok(
  $$select public.admin_review_import_row('5b600000-0000-4000-8000-000000000002', 'approve', '5b400000-0000-4000-8000-000000000003', 1)$$,
  'P0001',
  'version_conflict',
  'an unrelated existing product does not approve a row with no draft'
);
select is(
  (select review_status || ':' || record_version::text from public.import_rows where id = '5b600000-0000-4000-8000-000000000002'),
  'pending:1',
  'a missing draft leaves the row pending'
);
select throws_ok(
  $$select public.admin_review_import_row('5b600000-0000-4000-8000-000000000005', 'approve', '5b400000-0000-4000-8000-000000000002', 1)$$,
  'P0001',
  'version_conflict',
  'a contradictory draft identity is rejected'
);

select is(
  (public.admin_review_import_row('5b600000-0000-4000-8000-000000000003', 'link', '5b400000-0000-4000-8000-000000000004', 1)->>'ok')::boolean,
  true,
  'a link to the chosen product applies'
);
select is(
  (public.admin_review_import_row('5b600000-0000-4000-8000-000000000003', 'link', '5b400000-0000-4000-8000-000000000004', 1)->>'duplicate')::boolean,
  true,
  'the same link and the same target is a duplicate'
);
select throws_ok(
  $$select public.admin_review_import_row('5b600000-0000-4000-8000-000000000003', 'link', '5b400000-0000-4000-8000-000000000005', 1)$$,
  'P0001',
  'version_conflict',
  'the same link for a different target conflicts'
);
select is(
  (select product_id::text from public.source_mappings where source_name = 'Shelf' and external_kind = 'code' and external_value = 'LINK'),
  '5b400000-0000-4000-8000-000000000004',
  'a contradictory link does not replace the mapping'
);

select throws_ok(
  $$select public.admin_review_import_row('5b600000-0000-4000-8000-000000000004', 'reject', '5b400000-0000-4000-8000-000000000003', 1)$$,
  'P0001',
  'version_conflict',
  'a contradictory rejection identity is rejected'
);
select is(
  (select review_status from public.import_rows where id = '5b600000-0000-4000-8000-000000000004'),
  'pending',
  'a contradictory rejection leaves the row pending'
);
select is(
  (public.admin_review_import_row('5b600000-0000-4000-8000-000000000004', 'reject', null, 1)->>'ok')::boolean,
  true,
  'a rejection with no supplied product applies'
);

select throws_ok(
  $$select public.admin_review_import_row('5b600000-0000-4000-8000-000000000006', 'approve', '5b400000-0000-4000-8000-000000000001', 0)$$,
  'P0001',
  'unversioned_import_review',
  'an invalid expected version is rejected'
);
select is(
  (select review_status || ':' || record_version::text from public.import_rows where id = '5b600000-0000-4000-8000-000000000006'),
  'pending:1',
  'an invalid version leaves the row pending'
);

select pg_temp.use_sub('5b200000-0000-4000-8000-000000000001');
select is(
  (public.sync_push(jsonb_build_array(pg_temp.ev(
    '5b700000-0000-4000-8000-000000000001', 1, '5b100000-0000-4000-8000-000000000001', 1, 'import_row_reviewed', '5b300000-0000-4000-8000-000000000002',
    jsonb_build_object('row_id', '5b600000-0000-4000-8000-000000000005', 'job_id', '5b500000-0000-4000-8000-000000000002', 'action', 'approve', 'product_id', '5b400000-0000-4000-8000-000000000001', 'record_version', 2)
  )))->'results'->0->>'reason'),
  'version_conflict',
  'an incorrect job identity is rejected'
);
select pg_temp.use_sub('5b200000-0000-4000-8000-000000000002');
select is(
  (select review_status from public.import_rows where id = '5b600000-0000-4000-8000-000000000005'),
  'pending',
  'an incorrect job leaves the row pending'
);
select is(
  (public.admin_void_sequence('5b100000-0000-4000-8000-000000000001', 1, 1, 'Release the rejected job identity')->>'ok')::boolean,
  true,
  'the rejected job sequence can be voided'
);

select pg_temp.use_sub('5b200000-0000-4000-8000-000000000001');
select is(
  (public.sync_push(jsonb_build_array(pg_temp.ev(
    '5b700000-0000-4000-8000-000000000002', 2, '5b100000-0000-4000-8000-000000000001', 1, 'import_row_reviewed', '5b300000-0000-4000-8000-000000000002',
    jsonb_build_object('row_id', '5b600000-0000-4000-8000-000000000006', 'job_id', '5b500000-0000-4000-8000-000000000001', 'action', 'approve', 'product_id', '5b400000-0000-4000-8000-000000000001', 'record_version', 4)
  )))->'results'->0->>'reason'),
  'version_conflict',
  'an invalid resulting version is rejected'
);
select is(
  (public.sync_import_review_state('5b600000-0000-4000-8000-000000000001')->>'decision_product_id'),
  '5b400000-0000-4000-8000-000000000001',
  'the device can read the authoritative approval target'
);
select is(
  (select count(*)::int from public.import_rows where id = '5b600000-0000-4000-8000-000000000001'),
  0,
  'the device still cannot select import rows'
);

select pg_temp.use_sub('5b200000-0000-4000-8000-000000000002');
select throws_ok(
  $$select public.sync_import_review_state('5b600000-0000-4000-8000-000000000001')$$,
  '42501',
  'device_unauthorized',
  'an administrator session cannot call the device review-state function'
);
select pg_temp.use_sub('5b200000-0000-4000-8000-000000000003');
select throws_ok(
  $$select public.sync_import_review_state('5b600000-0000-4000-8000-000000000001')$$,
  '42501',
  'device_unauthorized',
  'a staff session cannot call the device review-state function'
);

select * from finish();
rollback;
