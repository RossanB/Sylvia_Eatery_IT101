begin;

select no_plan();

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
) values
  ('00000000-0000-0000-0000-000000000000', '20000000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'owner@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-0000-0000-000000000000', '20000000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'cashier@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '20000000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'device@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '20000000-0000-4000-8000-000000000004', 'authenticated', 'authenticated', 'former@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '');

insert into public.profiles (id, auth_user_id, role, display_name) values
  ('30000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', 'admin', 'Synthetic owner'),
  ('30000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000002', 'staff', 'Synthetic cashier'),
  ('30000000-0000-4000-8000-000000000004', '20000000-0000-4000-8000-000000000004', 'admin', 'Synthetic former');
update public.profiles set disabled_at = now() where id = '30000000-0000-4000-8000-000000000004';

insert into public.employees (id, profile_id) values
  ('40000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000001'),
  ('40000000-0000-4000-8000-000000000002', '30000000-0000-4000-8000-000000000002');

insert into public.kiosk_devices (id, auth_user_id, label, device_class, activation_state, origin_enabled) values
  ('50000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000003', 'Synthetic kiosk', 'windows_kiosk', 'active', true);

select set_config('app.stock_write', 'on', true);
insert into public.products (
  id, sku, status, source_label, name, selling_price_centavos, base_unit, location_id, record_version
) values
  ('60000000-0000-4000-8000-000000000001', 'SYL-00999', 'active', 'Synthetic crackers', 'Synthetic crackers', null, 'piece', '10000000-0000-4000-8000-000000000001', 1),
  ('60000000-0000-4000-8000-000000000002', null, 'draft', 'Synthetic draft', 'Synthetic draft', null, 'piece', '10000000-0000-4000-8000-000000000001', 1),
  ('60000000-0000-4000-8000-000000000003', 'SYL-00998', 'archived', 'Synthetic archived', 'Synthetic archived', 100, 'piece', '10000000-0000-4000-8000-000000000001', 1);
insert into public.stock_balances (product_id, quantity, has_baseline) values
  ('60000000-0000-4000-8000-000000000001', null, false),
  ('60000000-0000-4000-8000-000000000002', null, false),
  ('60000000-0000-4000-8000-000000000003', null, false);
select set_config('app.stock_write', 'off', true);

select throws_ok(
  $$update public.stock_balances set quantity = 1 where product_id = '60000000-0000-4000-8000-000000000001'$$,
  '42501',
  'direct_stock_write',
  'a direct balance write is rejected'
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

create function pg_temp.as_user(p_user uuid) returns void language plpgsql as $$
declare
  sid uuid;
begin
  sid := pg_temp.ensure_session(p_user);
  perform set_config('request.jwt.claim.sub', p_user::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated', 'session_id', sid)::text, true);
  execute 'set local role authenticated';
end $$;

select pg_temp.as_user('20000000-0000-4000-8000-000000000002');
select is(
  (select count(*) from public.staff_product_listing where name = 'Synthetic draft'),
  0::bigint,
  'staff listing hides drafts'
);
select is(
  (select selling_price_centavos from public.staff_product_listing where name = 'Synthetic crackers'),
  null,
  'null price stays null'
);
select throws_ok(
  $$select * from public.product_costs$$,
  '42501',
  'permission denied for table product_costs',
  'staff cannot select costs'
);
select throws_ok(
  $$select public.admin_change_price('60000000-0000-4000-8000-000000000001', 1500, false, 1)$$,
  '42501',
  'admin_required',
  'staff cannot change a price'
);
select throws_ok(
  $$select public.admin_set_employee_role('30000000-0000-4000-8000-000000000002', 'admin')$$,
  '42501',
  'admin_required',
  'staff cannot escalate a role'
);

reset role;
select pg_temp.as_user('20000000-0000-4000-8000-000000000004');
select throws_ok(
  $$select public.admin_read_cost('60000000-0000-4000-8000-000000000001')$$,
  '42501',
  'admin_required',
  'a disabled account cannot read costs'
);

reset role;
select pg_temp.as_user('20000000-0000-4000-8000-000000000001');
select is(
  (select public.admin_change_price('60000000-0000-4000-8000-000000000001', 1500, false, 1) ->> 'ok')::boolean,
  true,
  'admin price change is accepted'
);
select is((select count(*) from public.price_history where product_id = '60000000-0000-4000-8000-000000000001'), 1::bigint, 'one price history row');
select is((select count(*) from public.pos_update_tasks where product_id = '60000000-0000-4000-8000-000000000001'), 1::bigint, 'one POS task');
select is(
  (select public.admin_change_price('60000000-0000-4000-8000-000000000001', 0, false, 2) ->> 'error'),
  'confirm_zero',
  'zero is not stored without confirmation'
);
select is(
  (select public.admin_change_price('60000000-0000-4000-8000-000000000001', 0, true, 2) ->> 'ok')::boolean,
  true,
  'confirmed zero stays distinct from null'
);
select throws_ok(
  $$select public.admin_set_employee_role('30000000-0000-4000-8000-000000000001', 'staff')$$,
  '42501',
  'self_promotion',
  'an administrator cannot change their own role'
);
select is(
  (select public.admin_approve_draft('60000000-0000-4000-8000-000000000002') ->> 'ok')::boolean,
  true,
  'draft approval keeps unknown price'
);
select is(
  (select selling_price_centavos from public.products where id = '60000000-0000-4000-8000-000000000002'),
  null,
  'approval does not invent a price'
);
select ok(
  (select sku from public.products where id = '60000000-0000-4000-8000-000000000002') ~ '^SYL-[0-9]{5}$',
  'approval assigns a SYL sku'
);

reset role;
select throws_ok(
  $$insert into public.products (name, status, base_unit, location_id, sku) values ('Twin', 'active', 'piece', '10000000-0000-4000-8000-000000000001', 'SYL-00999')$$,
  '23505',
  'duplicate key value violates unique constraint "products_sku_unique"',
  'sku stays unique'
);
select lives_ok(
  $$insert into public.products (name, status, base_unit, location_id) values ('Synthetic crackers', 'draft', 'piece', '10000000-0000-4000-8000-000000000001')$$,
  'product names may match'
);

reset role;
select pg_temp.as_user('20000000-0000-4000-8000-000000000003');
select throws_ok(
  $$select public.admin_change_price('60000000-0000-4000-8000-000000000001', 100, false, 3)$$,
  '42501',
  'admin_required',
  'a device principal cannot call an admin RPC'
);

select * from finish();
rollback;
