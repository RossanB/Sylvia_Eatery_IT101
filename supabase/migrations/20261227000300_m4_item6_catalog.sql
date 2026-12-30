-- Item 6 administrator catalog helpers. Historical migrations stay unchanged.

create or replace function public.admin_save_barcode(p_product_id uuid, p_barcode text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  current public.products;
  cleaned text := nullif(btrim(coalesce(p_barcode, '')), '');
begin
  perform app_private.begin_operation();
  perform app_private.require_active_admin();
  select * into current from public.products where id = p_product_id for update;
  if current.id is null then
    return jsonb_build_object('ok', false, 'error', 'missing_product');
  end if;
  if current.status = 'draft' then
    return jsonb_build_object('ok', false, 'error', 'Approve the draft before saving a barcode.');
  end if;
  if current.status = 'archived' then
    return jsonb_build_object('ok', false, 'error', 'archived_product');
  end if;
  update public.products
  set barcode = cleaned, record_version = record_version + 1, updated_at = pg_catalog.now()
  where id = p_product_id;
  perform app_private.enqueue_product_snapshot(p_product_id, current.record_version);
  return jsonb_build_object('ok', true, 'id', p_product_id);
exception
  when unique_violation then
    return jsonb_build_object('ok', false, 'error', 'That barcode is already used.');
end;
$$;

create or replace function public.admin_add_alias(p_product_id uuid, p_alias text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  current public.products;
  cleaned text := btrim(coalesce(p_alias, ''));
begin
  perform app_private.begin_operation();
  perform app_private.require_active_admin();
  if length(cleaned) = 0 then
    return jsonb_build_object('ok', false, 'error', 'Enter an alias.');
  end if;
  select * into current from public.products where id = p_product_id for update;
  if current.id is null then
    return jsonb_build_object('ok', false, 'error', 'missing_product');
  end if;
  insert into public.product_aliases (product_id, alias) values (p_product_id, cleaned);
  perform app_private.enqueue_product_snapshot(p_product_id, current.record_version);
  return jsonb_build_object('ok', true, 'id', p_product_id);
end;
$$;

create or replace function public.admin_set_unit(p_product_id uuid, p_factor integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  current public.products;
begin
  perform app_private.begin_operation();
  perform app_private.require_active_admin();
  if p_factor is null or p_factor < 1 then
    return jsonb_build_object('ok', false, 'error', 'Enter a whole pack factor of 1 or more.');
  end if;
  select * into current from public.products where id = p_product_id for update;
  if current.id is null then
    return jsonb_build_object('ok', false, 'error', 'missing_product');
  end if;
  delete from public.product_units where product_id = p_product_id;
  insert into public.product_units (product_id, label, factor) values (p_product_id, 'pack', p_factor);
  perform app_private.enqueue_product_snapshot(p_product_id, current.record_version);
  return jsonb_build_object('ok', true, 'id', p_product_id);
end;
$$;

create or replace function public.admin_restore_product(p_product_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  current public.products;
begin
  perform app_private.begin_operation();
  perform app_private.require_active_admin();
  select * into current from public.products where id = p_product_id for update;
  if current.id is null then
    return jsonb_build_object('ok', false, 'error', 'missing_product');
  end if;
  if current.status <> 'archived' then
    return jsonb_build_object('ok', false, 'error', 'That product is not archived.');
  end if;
  update public.products
  set status = 'active', record_version = record_version + 1, updated_at = pg_catalog.now()
  where id = p_product_id;
  perform app_private.enqueue_product_snapshot(p_product_id, current.record_version);
  return jsonb_build_object('ok', true, 'id', p_product_id);
end;
$$;

revoke all on function public.admin_save_barcode(uuid, text) from public, anon;
revoke all on function public.admin_add_alias(uuid, text) from public, anon;
revoke all on function public.admin_set_unit(uuid, integer) from public, anon;
revoke all on function public.admin_restore_product(uuid) from public, anon;
grant execute on function public.admin_save_barcode(uuid, text) to authenticated;
grant execute on function public.admin_add_alias(uuid, text) to authenticated;
grant execute on function public.admin_set_unit(uuid, integer) to authenticated;
grant execute on function public.admin_restore_product(uuid) to authenticated;
