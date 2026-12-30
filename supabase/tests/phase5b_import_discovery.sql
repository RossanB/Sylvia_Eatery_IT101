begin;

select no_plan();

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
) values
  ('00000000-0000-4000-8000-000000000000', '5c200000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'phase5b-device@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '5c200000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'phase5b-admin@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '5c200000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'phase5b-staff@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '');

insert into public.profiles (id, auth_user_id, role, display_name) values
  ('5c300000-0000-4000-8000-000000000002', '5c200000-0000-4000-8000-000000000002', 'admin', 'Phase 5B owner'),
  ('5c300000-0000-4000-8000-000000000003', '5c200000-0000-4000-8000-000000000003', 'staff', 'Phase 5B cashier');
insert into public.kiosk_devices (id, auth_user_id, label, device_class, activation_state, origin_enabled) values
  ('5c100000-0000-4000-8000-000000000001', '5c200000-0000-4000-8000-000000000001', 'Phase 5B kiosk', 'windows_kiosk', 'active', true);

select set_config('app.stock_write', 'on', true);
insert into public.products (id, status, name, source_label, base_unit, location_id, record_version)
select '5c400000-0000-4000-8000-000000000001', 'draft', 'Draft crackers', 'Shelf:code:00123', 'piece', id, 1
from public.locations where is_default;
insert into public.products (id, sku, status, name, source_label, base_unit, location_id, record_version)
select '5c400000-0000-4000-8000-000000000002', 'SYL-00901', 'active', 'Link crackers', 'Link crackers', 'piece', id, 1
from public.locations where is_default;
select set_config('app.stock_write', 'off', true);

insert into public.import_jobs (id, source_name, file_hash, status) values
  ('5c500000-0000-4000-8000-000000000001', 'Shelf', 'phase5b-file', 'staged'),
  ('5c500000-0000-4000-8000-000000000002', 'Shelf', 'phase5b-cancel', 'cancelled');

insert into public.import_rows (id, job_id, row_number, raw, review_status, decision_product_id) values
  ('5c600000-0000-4000-8000-000000000001', '5c500000-0000-4000-8000-000000000001', 1, '{"source_name":"Shelf","source_key":"code:00123","import_type":"catalog","original_name":"Crackers","draft_id":"5c400000-0000-4000-8000-000000000001","code":"00123"}'::jsonb, 'approve', null),
  ('5c600000-0000-4000-8000-000000000002', '5c500000-0000-4000-8000-000000000001', 2, '{"source_name":"Shelf","source_key":"code:LINK","import_type":"catalog","original_name":"Link"}'::jsonb, 'link', null),
  ('5c600000-0000-4000-8000-000000000003', '5c500000-0000-4000-8000-000000000001', 3, '{"source_name":"Shelf","source_key":"name:old","import_type":"catalog","original_name":"Old"}'::jsonb, 'reject', null),
  ('5c600000-0000-4000-8000-000000000004', '5c500000-0000-4000-8000-000000000001', 4, '{"source_name":"Shelf","source_key":"code:AMBIG","import_type":"catalog","original_name":"Ambiguous"}'::jsonb, 'approve', null),
  ('5c600000-0000-4000-8000-000000000005', '5c500000-0000-4000-8000-000000000002', 1, '{"source_name":"Shelf","source_key":"code:CANCEL","import_type":"catalog","original_name":"Cancelled","draft_id":"5c400000-0000-4000-8000-000000000001"}'::jsonb, 'pending', null);

insert into public.source_mappings (source_name, external_kind, external_value, product_id)
values ('Shelf', 'code', 'LINK', '5c400000-0000-4000-8000-000000000002');

select app_private.canonicalize_historical_import_statuses();

select is((select review_status from public.import_rows where id = '5c600000-0000-4000-8000-000000000001'), 'approved', 'an unambiguous approve token is canonicalized');
select is((select decision_product_id from public.import_rows where id = '5c600000-0000-4000-8000-000000000001'), null, 'canonicalization does not invent a decision product');
select is((select review_status from public.import_rows where id = '5c600000-0000-4000-8000-000000000002'), 'linked', 'an unambiguous link token is canonicalized');
select is((select review_status from public.import_rows where id = '5c600000-0000-4000-8000-000000000003'), 'rejected', 'an unambiguous reject token is canonicalized');
select is((select review_status from public.import_rows where id = '5c600000-0000-4000-8000-000000000004'), 'approve', 'an ambiguous historical approval stays held');
select is((select code from (select raw->>'code' as code from public.import_rows where id = '5c600000-0000-4000-8000-000000000001') stored), '00123', 'a leading-zero code stays text');

select throws_ok(
  $$insert into public.import_rows (id, job_id, row_number, raw) values ('5c600000-0000-4000-8000-000000000099', '5c500000-0000-4000-8000-000000000001', 9, '{"source_name":"Shelf","customer":"Ada Private"}'::jsonb)$$,
  'P0001',
  'invalid_payload',
  'a private field is refused by the structured allowlist'
);

select throws_ok(
  $$select app_private.apply_import_row('{"job_id":"5c500000-0000-4000-8000-000000000002","row_id":"5c600000-0000-4000-8000-000000000098","row_number":2,"raw":{"source_name":"Shelf","import_type":"catalog"}}'::jsonb)$$,
  'P0001',
  'version_conflict',
  'a cancelled job does not accept another staged row'
);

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

select pg_temp.use_sub('5c200000-0000-4000-8000-000000000002');
set local role authenticated;
select throws_ok(
  $$select public.admin_review_import_row('5c600000-0000-4000-8000-000000000005', 'approve', '5c400000-0000-4000-8000-000000000001', 1)$$,
  'P0001',
  'version_conflict',
  'a cancelled job is not reviewable'
);
reset role;

select pg_temp.use_sub('5c200000-0000-4000-8000-000000000003');
set local role authenticated;
select is((select count(*)::int from public.import_rows), 0, 'staff cannot read import rows');
select throws_ok(
  $$select * from public.product_costs$$,
  '42501',
  'permission denied for table product_costs',
  'staff cannot read costs'
);
reset role;

select * from finish();
rollback;
