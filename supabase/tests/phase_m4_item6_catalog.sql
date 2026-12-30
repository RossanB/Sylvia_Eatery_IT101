begin;

select no_plan();

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
) values
  ('00000000-0000-4000-8000-000000000000', '2c000000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'item6c-admin@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-4000-8000-000000000000', '2c000000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'item6c-staff@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '');

insert into public.profiles (id, auth_user_id, role, display_name)
values
  ('3c000000-0000-4000-8000-000000000001', '2c000000-0000-4000-8000-000000000001', 'admin', 'Item 6 catalog admin'),
  ('3c000000-0000-4000-8000-000000000002', '2c000000-0000-4000-8000-000000000002', 'staff', 'Item 6 catalog staff');

insert into public.employees (id, profile_id)
values
  ('4c000000-0000-4000-8000-000000000001', '3c000000-0000-4000-8000-000000000001'),
  ('4c000000-0000-4000-8000-000000000002', '3c000000-0000-4000-8000-000000000002');

select set_config('app.stock_write', 'on', true);
insert into public.products (id, status, source_label, name, selling_price_centavos, base_unit, location_id, sku)
values (
  '6c000000-0000-4000-8000-000000000001',
  'active',
  'Catalog helper product',
  'Catalog helper product',
  1500,
  'piece',
  '10000000-0000-4000-8000-000000000001',
  'SYL-96001'
);

insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision)
values ('6c000000-0000-4000-8000-000000000001', 4, true, 1);
select set_config('app.stock_write', 'off', true);

create function pg_temp.ensure_session(p_user uuid) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  sid uuid;
begin
  sid := gen_random_uuid();
  insert into auth.sessions (id, user_id, created_at, updated_at) values (sid, p_user, now(), now());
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

select pg_temp.as_user('2c000000-0000-4000-8000-000000000001');
select is((select public.admin_save_barcode('6c000000-0000-4000-8000-000000000001', 'ITEM6BAR') ->> 'ok'), 'true', 'an administrator can save a barcode');
select is((select public.admin_add_alias('6c000000-0000-4000-8000-000000000001', 'Helper alias') ->> 'ok'), 'true', 'an administrator can save an alias');
select is((select public.admin_add_alias('6c000000-0000-4000-8000-000000000001', 'Helper alias') ->> 'ok'), 'true', 'repeating the same alias stays successful');
select is((select public.admin_set_unit('6c000000-0000-4000-8000-000000000001', 12) ->> 'ok'), 'true', 'an administrator can save a pack factor');
select is((select public.admin_archive_product('6c000000-0000-4000-8000-000000000001') ->> 'ok'), 'true', 'an administrator can archive a product');
select is((select public.admin_restore_product('6c000000-0000-4000-8000-000000000001') ->> 'ok'), 'true', 'an administrator can restore an archived product');

reset role;
select is((select barcode from public.products where id = '6c000000-0000-4000-8000-000000000001'), 'ITEM6BAR', 'the saved barcode is stored');
select is((select alias from public.product_aliases where product_id = '6c000000-0000-4000-8000-000000000001'), 'Helper alias', 'the saved alias is stored');
select is((select count(*)::integer from public.product_aliases where product_id = '6c000000-0000-4000-8000-000000000001'), 1, 'the same alias is stored once');
select is((select factor from public.product_units where product_id = '6c000000-0000-4000-8000-000000000001'), 12, 'the saved pack factor is stored');
select is((select status from public.products where id = '6c000000-0000-4000-8000-000000000001'), 'active', 'restore returns the product to active');

select pg_temp.as_user('2c000000-0000-4000-8000-000000000002');
select throws_ok($$select public.admin_save_barcode('6c000000-0000-4000-8000-000000000001', 'STAFFBAR')$$, '42501', 'admin_required', 'staff cannot save a barcode');
select throws_ok($$select public.admin_add_alias('6c000000-0000-4000-8000-000000000001', 'Staff alias')$$, '42501', 'admin_required', 'staff cannot save an alias');
select throws_ok($$select public.admin_set_unit('6c000000-0000-4000-8000-000000000001', 6)$$, '42501', 'admin_required', 'staff cannot save a pack factor');

select * from finish();
rollback;
