-- SECURITY DEFINER helpers read profiles and devices for RLS without recursive policies.
-- Public RPCs are SECURITY DEFINER because authenticated has no table writes.
-- Each one checks auth.uid() against profiles before it changes anything.
-- search_path is empty. EXECUTE is revoked from PUBLIC and anon, then granted narrowly.

create function app_private.is_active_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.profiles
    where auth_user_id = auth.uid()
      and role = 'admin'
      and disabled_at is null
  );
$$;

create function app_private.is_active_staff()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.profiles
    where auth_user_id = auth.uid()
      and role = 'staff'
      and disabled_at is null
  );
$$;

create function app_private.is_active_device()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.kiosk_devices
    where auth_user_id = auth.uid()
      and revoked_at is null
  );
$$;

create function app_private.require_active_admin()
returns public.profiles
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  actor public.profiles;
begin
  select * into actor
  from public.profiles
  where auth_user_id = auth.uid()
    and role = 'admin'
    and disabled_at is null;
  if actor.id is null then
    raise exception 'admin_required' using errcode = '42501';
  end if;
  return actor;
end;
$$;

create function app_private.write_price(
  p_product uuid,
  p_centavos bigint,
  p_confirm boolean,
  p_base bigint,
  p_actor uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_price bigint;
  current_version bigint;
  product_status text;
  event_id uuid := coalesce(
    nullif(pg_catalog.current_setting('app.price_event_id', true), '')::uuid,
    gen_random_uuid()
  );
begin
  select selling_price_centavos, record_version, status
  into current_price, current_version, product_status
  from public.products
  where id = p_product
  for update;
  if current_version is null then
    raise exception 'missing_product' using errcode = 'P0001';
  end if;
  if product_status = 'archived' then
    raise exception 'archived_product' using errcode = 'P0001';
  end if;
  if p_base is distinct from current_version then
    raise exception 'version_conflict' using errcode = 'P0001';
  end if;
  if p_centavos is not null and (p_centavos < 0 or p_centavos >= 10000000000) then
    raise exception 'price_out_of_range' using errcode = 'P0001';
  end if;
  if p_centavos = 0 and not coalesce(p_confirm, false) then
    raise exception 'confirm_zero' using errcode = 'P0001';
  end if;
  if current_price is not distinct from p_centavos then
    return null;
  end if;
  insert into public.price_history (product_id, event_id, old_centavos, new_centavos, actor_profile_id)
  values (p_product, event_id, current_price, p_centavos, p_actor);
  insert into public.pos_update_tasks (id, product_id, price_event_id)
  values (event_id, p_product, event_id);
  update public.products
  set selling_price_centavos = p_centavos,
      record_version = record_version + 1,
      updated_at = pg_catalog.now()
  where id = p_product;
  perform app_private.enqueue_command(
    'price_change',
    jsonb_build_object(
      'product_id', p_product,
      'event_id', event_id,
      'pos_task_id', event_id,
      'old_centavos', current_price,
      'new_centavos', p_centavos
    ),
    current_version
  );
  return event_id;
end;
$$;

create function public.admin_create_product(
  p_name text,
  p_category text,
  p_review_note text,
  p_price_centavos bigint,
  p_confirm_zero boolean,
  p_base_unit text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor public.profiles;
  product_id uuid;
  sku text;
  location_id uuid;
  unit text := coalesce(p_base_unit, 'piece');
begin
  actor := app_private.require_active_admin();
  if unit not in ('piece', 'gram', 'milliliter') then
    return jsonb_build_object('ok', false, 'error', 'Choose a base unit.');
  end if;
  if p_name is null or length(btrim(p_name)) = 0 then
    return jsonb_build_object('ok', false, 'error', 'Enter a product name.');
  end if;
  select id into location_id from public.locations where is_default;
  sku := app_private.next_sku();
  insert into public.products (
    sku, status, source_label, name, category_id, selling_price_centavos, base_unit, review_note, location_id
  ) values (
    sku, 'active', btrim(p_name), btrim(p_name), app_private.category_for(p_category),
    null, unit, nullif(btrim(coalesce(p_review_note, '')), ''), location_id
  ) returning id into product_id;
  perform set_config('app.stock_write', 'on', true);
  insert into public.stock_balances (product_id, quantity, has_baseline)
  values (product_id, null, false);
  if p_price_centavos is not null then
    perform app_private.write_price(product_id, p_price_centavos, coalesce(p_confirm_zero, false), 1, actor.id);
  end if;
  perform app_private.enqueue_command(
    'product_upsert',
    jsonb_build_object('product_id', product_id, 'sku', sku, 'status', 'active'),
    1
  );
  return jsonb_build_object('ok', true, 'id', product_id, 'sku', sku);
exception
  when sqlstate 'P0001' then
    return jsonb_build_object('ok', false, 'error', sqlerrm);
end;
$$;

create function public.admin_update_product(
  p_product_id uuid,
  p_name text,
  p_category text,
  p_review_note text,
  p_base_version bigint
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor public.profiles;
  current_version bigint;
  product_status text;
begin
  actor := app_private.require_active_admin();
  select record_version, status into current_version, product_status
  from public.products where id = p_product_id for update;
  if current_version is null then
    return jsonb_build_object('ok', false, 'error', 'missing_product');
  end if;
  if product_status = 'archived' then
    return jsonb_build_object('ok', false, 'error', 'archived_product');
  end if;
  if p_base_version is distinct from current_version then
    return jsonb_build_object('ok', false, 'error', 'version_conflict');
  end if;
  update public.products
  set name = btrim(p_name),
      category_id = app_private.category_for(p_category),
      review_note = nullif(btrim(coalesce(p_review_note, '')), ''),
      record_version = record_version + 1,
      updated_at = pg_catalog.now()
  where id = p_product_id;
  perform app_private.enqueue_command(
    'product_upsert',
    jsonb_build_object('product_id', p_product_id, 'name', btrim(p_name)),
    current_version
  );
  return jsonb_build_object('ok', true, 'id', p_product_id);
end;
$$;

create function public.admin_approve_draft(p_product_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor public.profiles;
  current public.products;
  assigned_sku text;
begin
  actor := app_private.require_active_admin();
  select * into current from public.products where id = p_product_id for update;
  if current.id is null then
    return jsonb_build_object('ok', false, 'error', 'missing_product');
  end if;
  if current.status = 'archived' then
    return jsonb_build_object('ok', false, 'error', 'archived_product');
  end if;
  if current.status <> 'draft' then
    return jsonb_build_object('ok', false, 'error', 'already_active');
  end if;
  assigned_sku := coalesce(current.sku, app_private.next_sku());
  update public.products
  set status = 'active',
      sku = assigned_sku,
      source_label = current.source_label,
      review_note = current.review_note,
      selling_price_centavos = current.selling_price_centavos,
      barcode = current.barcode,
      record_version = record_version + 1,
      updated_at = pg_catalog.now()
  where id = p_product_id;
  perform app_private.enqueue_command(
    'product_upsert',
    jsonb_build_object('product_id', p_product_id, 'sku', assigned_sku, 'status', 'active'),
    current.record_version
  );
  return jsonb_build_object('ok', true, 'id', p_product_id, 'sku', assigned_sku);
end;
$$;

create function public.admin_change_price(
  p_product_id uuid,
  p_centavos bigint,
  p_confirm_zero boolean,
  p_base_version bigint
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor public.profiles;
  event_id uuid;
begin
  actor := app_private.require_active_admin();
  event_id := app_private.write_price(p_product_id, p_centavos, coalesce(p_confirm_zero, false), p_base_version, actor.id);
  return jsonb_build_object('ok', true, 'event_id', event_id);
exception
  when sqlstate 'P0001' then
    return jsonb_build_object('ok', false, 'error', sqlerrm);
end;
$$;

create function public.admin_save_product(
  p_product_id uuid,
  p_name text,
  p_category text,
  p_review_note text,
  p_base_version bigint,
  p_price_centavos bigint,
  p_confirm_zero boolean
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor public.profiles;
  current_price bigint;
  current_version bigint;
  product_status text;
begin
  actor := app_private.require_active_admin();
  if p_name is null or length(btrim(p_name)) = 0 then
    return jsonb_build_object('ok', false, 'error', 'Enter a product name.');
  end if;
  select selling_price_centavos, record_version, status
  into current_price, current_version, product_status
  from public.products
  where id = p_product_id
  for update;
  if current_version is null then
    return jsonb_build_object('ok', false, 'error', 'missing_product');
  end if;
  if product_status = 'archived' then
    return jsonb_build_object('ok', false, 'error', 'archived_product');
  end if;
  if p_base_version is distinct from current_version then
    return jsonb_build_object('ok', false, 'error', 'version_conflict');
  end if;
  update public.products
  set name = btrim(p_name),
      category_id = app_private.category_for(p_category),
      review_note = nullif(btrim(coalesce(p_review_note, '')), ''),
      record_version = record_version + 1,
      updated_at = pg_catalog.now()
  where id = p_product_id;
  if current_price is distinct from p_price_centavos then
    perform app_private.write_price(p_product_id, p_price_centavos, coalesce(p_confirm_zero, false), current_version + 1, actor.id);
  end if;
  perform app_private.enqueue_command(
    'product_upsert',
    jsonb_build_object('product_id', p_product_id, 'name', btrim(p_name)),
    current_version
  );
  return jsonb_build_object('ok', true, 'id', p_product_id);
exception
  when sqlstate 'P0001' then
    return jsonb_build_object('ok', false, 'error', sqlerrm);
end;
$$;

create function public.admin_change_cost(
  p_product_id uuid,
  p_centavos bigint,
  p_confirm_zero boolean
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor public.profiles;
  previous bigint;
begin
  actor := app_private.require_active_admin();
  if not exists (select 1 from public.products where id = p_product_id and status <> 'archived') then
    return jsonb_build_object('ok', false, 'error', 'missing_product');
  end if;
  if p_centavos is not null and (p_centavos < 0 or p_centavos >= 10000000000) then
    return jsonb_build_object('ok', false, 'error', 'cost_out_of_range');
  end if;
  if p_centavos = 0 and not coalesce(p_confirm_zero, false) then
    return jsonb_build_object('ok', false, 'error', 'confirm_zero');
  end if;
  select cost_centavos into previous from public.product_costs where product_id = p_product_id;
  insert into public.product_costs (product_id, cost_centavos)
  values (p_product_id, p_centavos)
  on conflict (product_id) do update
  set cost_centavos = excluded.cost_centavos, updated_at = pg_catalog.now();
  insert into public.cost_history (product_id, old_centavos, new_centavos, actor_profile_id)
  values (p_product_id, previous, p_centavos, actor.id);
  perform app_private.enqueue_command(
    'cost_change',
    jsonb_build_object('product_id', p_product_id, 'new_centavos', p_centavos),
    null
  );
  return jsonb_build_object('ok', true);
end;
$$;

create function public.admin_read_cost(p_product_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  amount bigint;
begin
  perform app_private.require_active_admin();
  select cost_centavos into amount from public.product_costs where product_id = p_product_id;
  return jsonb_build_object('ok', true, 'cost_centavos', amount);
end;
$$;

create function public.admin_valuation()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  total bigint;
begin
  perform app_private.require_active_admin();
  select coalesce(sum(b.quantity * c.cost_centavos), 0)
  into total
  from public.stock_balances b
  join public.product_costs c on c.product_id = b.product_id
  where b.quantity is not null and c.cost_centavos is not null;
  return jsonb_build_object('ok', true, 'total_centavos', total);
end;
$$;

create function public.admin_archive_product(p_product_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor public.profiles;
  current_version bigint;
begin
  actor := app_private.require_active_admin();
  select record_version into current_version from public.products where id = p_product_id for update;
  if current_version is null then
    return jsonb_build_object('ok', false, 'error', 'missing_product');
  end if;
  update public.products
  set status = 'archived', record_version = record_version + 1, updated_at = pg_catalog.now()
  where id = p_product_id;
  perform app_private.enqueue_command(
    'product_upsert',
    jsonb_build_object('product_id', p_product_id, 'status', 'archived'),
    current_version
  );
  return jsonb_build_object('ok', true);
end;
$$;

create function public.admin_set_tracking(p_product_id uuid, p_enabled boolean)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform app_private.require_active_admin();
  update public.products
  set track_stock = p_enabled, record_version = record_version + 1, updated_at = pg_catalog.now()
  where id = p_product_id;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'missing_product');
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

create function public.admin_edit_employee(p_profile_id uuid, p_display_name text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform app_private.require_active_admin();
  if p_display_name is null or length(btrim(p_display_name)) = 0 then
    return jsonb_build_object('ok', false, 'error', 'Enter a name.');
  end if;
  update public.profiles
  set display_name = btrim(p_display_name), record_version = record_version + 1
  where id = p_profile_id;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'missing_profile');
  end if;
  perform app_private.enqueue_command(
    'employee_upsert',
    jsonb_build_object('profile_id', p_profile_id, 'display_name', btrim(p_display_name)),
    null
  );
  return jsonb_build_object('ok', true);
end;
$$;

create function public.admin_set_employee_role(p_profile_id uuid, p_role text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_auth uuid;
begin
  perform app_private.require_active_admin();
  if p_role not in ('admin', 'staff') then
    return jsonb_build_object('ok', false, 'error', 'Choose a role.');
  end if;
  select auth_user_id into target_auth from public.profiles where id = p_profile_id;
  if target_auth is null then
    return jsonb_build_object('ok', false, 'error', 'missing_profile');
  end if;
  if target_auth = auth.uid() then
    raise exception 'self_promotion' using errcode = '42501';
  end if;
  update public.profiles set role = p_role, record_version = record_version + 1 where id = p_profile_id;
  perform app_private.enqueue_command(
    'employee_upsert',
    jsonb_build_object('profile_id', p_profile_id, 'role', p_role),
    null
  );
  return jsonb_build_object('ok', true);
end;
$$;

create function public.admin_disable_employee(p_profile_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor public.profiles;
  next_epoch integer;
  target_auth uuid;
begin
  actor := app_private.require_active_admin();
  if exists (
    select 1
    from public.attendance_shifts s
    join public.employees e on e.id = s.employee_id
    where e.profile_id = p_profile_id and s.clock_out_at is null
  ) then
    return jsonb_build_object('ok', false, 'error', 'Close the open shift before disabling this account.');
  end if;
  update public.profiles
  set disabled_at = coalesce(disabled_at, pg_catalog.now()),
      credential_epoch = credential_epoch + 1,
      record_version = record_version + 1
  where id = p_profile_id
  returning credential_epoch, auth_user_id into next_epoch, target_auth;
  if next_epoch is null then
    return jsonb_build_object('ok', false, 'error', 'missing_profile');
  end if;
  perform app_private.enqueue_command(
    'credential_epoch_changed',
    jsonb_build_object('profile_id', p_profile_id, 'auth_user_id', target_auth, 'credential_epoch', next_epoch),
    null
  );
  perform app_private.enqueue_command(
    'employee_upsert',
    jsonb_build_object('profile_id', p_profile_id, 'disabled', true),
    null
  );
  return jsonb_build_object('ok', true, 'credential_epoch', next_epoch);
end;
$$;

create function public.record_credential_rotation()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  next_epoch integer;
  profile_id uuid;
  user_id uuid := auth.uid();
begin
  update public.profiles
  set credential_epoch = credential_epoch + 1,
      record_version = record_version + 1
  where auth_user_id = user_id and disabled_at is null
  returning id, credential_epoch into profile_id, next_epoch;
  if profile_id is null then
    raise exception 'active_account_required' using errcode = '42501';
  end if;
  perform app_private.enqueue_command(
    'credential_epoch_changed',
    jsonb_build_object('profile_id', profile_id, 'auth_user_id', user_id, 'credential_epoch', next_epoch),
    null
  );
  return jsonb_build_object('ok', true, 'credential_epoch', next_epoch);
end;
$$;

create function public.admin_file_adjustment(p_product_id uuid, p_delta bigint, p_note text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  request_id uuid;
begin
  perform app_private.require_active_admin();
  if p_note is null or length(btrim(p_note)) = 0 then
    return jsonb_build_object('ok', false, 'error', 'Add a note.');
  end if;
  if p_delta is null or p_delta = 0 then
    return jsonb_build_object('ok', false, 'error', 'Enter a non-zero adjustment.');
  end if;
  insert into public.adjustment_requests (product_id, quantity_delta, note, status)
  values (p_product_id, p_delta, btrim(p_note), 'waiting')
  returning id into request_id;
  perform app_private.enqueue_command(
    'adjustment_request',
    jsonb_build_object('request_id', request_id, 'product_id', p_product_id, 'quantity_delta', p_delta),
    null
  );
  return jsonb_build_object('ok', true, 'id', request_id);
end;
$$;

create function app_private.closing_violation(p_checklist jsonb, p_closing boolean)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  checklist jsonb := coalesce(p_checklist, '{}'::jsonb);
  imported boolean := coalesce((checklist->>'posImported')::boolean, false);
  skipped boolean := coalesce((checklist->>'importSkipped')::boolean, false);
  skip_reason text := btrim(coalesce(checklist->>'skipReason', ''));
  exception_on boolean := coalesce((checklist->>'shiftException')::boolean, false);
  exception_reason text := btrim(coalesce(checklist->>'shiftExceptionReason', ''));
  open_shift boolean;
begin
  if not p_closing then
    return null;
  end if;
  if imported = skipped or (skipped and skip_reason = '') then
    return 'Finish the required reviews before closing the day.';
  end if;
  if coalesce((checklist->>'pendingProductsNoted')::boolean, false) is not true
     or coalesce((checklist->>'spoilageNoted')::boolean, false) is not true
     or coalesce((checklist->>'shiftsChecked')::boolean, false) is not true
     or coalesce((checklist->>'backupNoted')::boolean, false) is not true then
    return 'Finish the required reviews before closing the day.';
  end if;
  if exception_on and exception_reason = '' then
    return 'Finish the required reviews before closing the day.';
  end if;
  select exists (
    select 1 from public.attendance_shifts shifts where shifts.clock_out_at is null
  ) into open_shift;
  if open_shift and (exception_on is not true or exception_reason = '') then
    return 'Finish the required reviews before closing the day.';
  end if;
  return null;
end;
$$;

create function public.admin_save_closing(p_business_date date, p_checklist jsonb, p_day_status text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  violation text;
begin
  perform app_private.require_active_admin();
  if p_day_status not in ('open', 'closed') then
    return jsonb_build_object('ok', false, 'error', 'Choose a day status.');
  end if;
  violation := app_private.closing_violation(p_checklist, p_day_status = 'closed');
  if violation is not null then
    return jsonb_build_object('ok', false, 'error', violation);
  end if;
  insert into public.closing_days (business_date, day_status, sync_status, checklist)
  values (p_business_date, p_day_status, 'unsynced', coalesce(p_checklist, '{}'::jsonb))
  on conflict (business_date) do update
  set day_status = excluded.day_status,
      checklist = excluded.checklist,
      updated_at = pg_catalog.now();
  return jsonb_build_object('ok', true);
end;
$$;

create function public.admin_restock_checkoff(p_product_id uuid, p_purchased boolean)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform app_private.require_active_admin();
  insert into public.restock_lines (product_id, purchased)
  values (p_product_id, p_purchased)
  on conflict (product_id) do update
  set purchased = excluded.purchased, updated_at = pg_catalog.now();
  perform app_private.enqueue_command(
    'restock_checkoff',
    jsonb_build_object('product_id', p_product_id, 'purchased', p_purchased),
    null
  );
  return jsonb_build_object('ok', true);
end;
$$;

create function public.admin_complete_pos_task(p_task_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform app_private.require_active_admin();
  update public.pos_update_tasks
  set status = 'done', done_at = pg_catalog.now()
  where id = p_task_id and status = 'open';
  if not found then
    return jsonb_build_object('ok', false, 'error', 'missing_task');
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

create function public.admin_correct_attendance(
  p_shift_id uuid,
  p_clock_in timestamptz,
  p_clock_out timestamptz,
  p_reason text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor public.profiles;
  shift public.attendance_shifts;
begin
  actor := app_private.require_active_admin();
  if p_reason is null or length(btrim(p_reason)) = 0 then
    return jsonb_build_object('ok', false, 'error', 'Add the reason for this correction.');
  end if;
  if p_clock_out is not null and p_clock_out < p_clock_in then
    return jsonb_build_object('ok', false, 'error', 'That interval is negative.');
  end if;
  select * into shift from public.attendance_shifts where id = p_shift_id for update;
  if shift.id is null then
    return jsonb_build_object('ok', false, 'error', 'missing_shift');
  end if;
  if exists (
    select 1 from public.attendance_shifts other
    where other.employee_id = shift.employee_id
      and other.id <> shift.id
      and other.clock_in_at < coalesce(p_clock_out, 'infinity'::timestamptz)
      and coalesce(other.clock_out_at, 'infinity'::timestamptz) > p_clock_in
  ) then
    return jsonb_build_object('ok', false, 'error', 'That correction overlaps another shift.');
  end if;
  insert into public.attendance_audit (
    shift_id, original_clock_in, original_clock_out, corrected_clock_in, corrected_clock_out, reason, actor_profile_id
  ) values (
    shift.id, shift.clock_in_at, shift.clock_out_at, p_clock_in, p_clock_out, btrim(p_reason), actor.id
  );
  update public.attendance_shifts
  set clock_in_at = p_clock_in, clock_out_at = p_clock_out
  where id = shift.id;
  perform app_private.enqueue_command(
    'attendance_correction',
    jsonb_build_object('shift_id', shift.id, 'reason', btrim(p_reason)),
    null
  );
  return jsonb_build_object('ok', true);
end;
$$;

create function public.admin_revoke_device(p_device_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_generation integer;
begin
  perform app_private.require_active_admin();
  update public.kiosk_devices
  set revoked_at = coalesce(revoked_at, pg_catalog.now())
  where id = p_device_id
  returning generation into current_generation;
  if current_generation is null then
    return jsonb_build_object('ok', false, 'error', 'missing_device');
  end if;
  perform app_private.enqueue_command(
    'device_revoked',
    jsonb_build_object('device_id', p_device_id, 'generation', current_generation),
    null
  );
  return jsonb_build_object('ok', true);
end;
$$;

create function public.admin_void_sequence(
  p_device_id uuid,
  p_generation integer,
  p_seq bigint,
  p_reason text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor public.profiles;
  device public.kiosk_devices;
begin
  actor := app_private.require_active_admin();
  if p_reason is null or length(btrim(p_reason)) = 0 then
    return jsonb_build_object('ok', false, 'error', 'Add a reason.');
  end if;
  select * into device from public.kiosk_devices where id = p_device_id for update;
  if device.id is null then
    return jsonb_build_object('ok', false, 'error', 'missing_device');
  end if;
  if p_generation is distinct from device.generation or p_seq is distinct from device.last_applied_seq + 1 then
    return jsonb_build_object('ok', false, 'error', 'void_not_head');
  end if;
  if exists (
    select 1 from public.applied_events applied
    where applied.device_id = device.id and applied.generation = p_generation and applied.device_seq = p_seq
  ) then
    return jsonb_build_object('ok', false, 'error', 'already_applied');
  end if;
  if not exists (
    select 1 from public.sync_rejections rejected
    where rejected.device_id = device.id and rejected.generation = p_generation and rejected.device_seq = p_seq
  ) then
    return jsonb_build_object('ok', false, 'error', 'void_without_rejection');
  end if;
  insert into public.sequence_voids (device_id, generation, device_seq, rejected_event_id, reason, actor_profile_id)
  select rejected.device_id, rejected.generation, rejected.device_seq, rejected.event_id, btrim(p_reason), actor.id
  from public.sync_rejections rejected
  where rejected.device_id = device.id and rejected.generation = p_generation and rejected.device_seq = p_seq;
  delete from public.sync_rejections rejected
  where rejected.device_id = device.id and rejected.generation = p_generation and rejected.device_seq = p_seq;
  update public.kiosk_devices set last_applied_seq = p_seq where id = device.id;
  return jsonb_build_object('ok', true);
end;
$$;

create view public.staff_product_listing
with (security_invoker = true) as
select
  p.id,
  p.name,
  p.sku,
  p.selling_price_centavos,
  case
    when b.quantity is null then 'Not counted'
    when b.quantity = 0 then 'In stock: 0'
    else 'In stock: ' || b.quantity::text
  end as stock_words,
  p.photo_path
from public.products p
left join public.stock_balances b on b.product_id = p.id
where p.status = 'active';

grant usage on schema public to anon, authenticated, service_role;
grant usage on schema app_private to anon, authenticated;

grant execute on function app_private.is_active_admin() to anon, authenticated;
grant execute on function app_private.is_active_staff() to anon, authenticated;
grant execute on function app_private.is_active_device() to anon, authenticated;
revoke all on function app_private.require_active_admin() from public, anon, authenticated;
revoke all on function app_private.write_price(uuid, bigint, boolean, bigint, uuid) from public, anon, authenticated;
revoke all on function app_private.enqueue_command(text, jsonb, bigint) from public, anon, authenticated;
revoke all on function app_private.next_sku() from public, anon, authenticated;
revoke all on function app_private.category_for(text) from public, anon, authenticated;
revoke all on function app_private.closing_violation(jsonb, boolean) from public, anon, authenticated;

do $$
declare
  tbl text;
begin
  foreach tbl in array array[
    'locations', 'profiles', 'employees', 'kiosk_devices', 'app_settings', 'app_compatibility',
    'categories', 'suppliers', 'products', 'product_aliases', 'product_units',
    'price_history', 'pos_update_tasks', 'product_costs', 'cost_history', 'batch_costs',
    'stock_balances', 'stock_batches', 'stock_movements', 'count_submissions', 'adjustment_requests',
    'applied_events', 'attendance_shifts', 'attendance_breaks', 'attendance_events', 'attendance_audit',
    'import_jobs', 'import_rows', 'import_templates', 'closing_days', 'restock_lines',
    'sync_command_counter', 'sync_commands', 'sync_command_receipts', 'sequence_voids', 'sync_rejections'
  ]
  loop
    execute format('alter table public.%I enable row level security', tbl);
    execute format('alter table public.%I force row level security', tbl);
    execute format('revoke all on table public.%I from public, anon, authenticated', tbl);
    execute format('grant all on table public.%I to service_role', tbl);
  end loop;
end $$;

grant select on table
  public.locations, public.profiles, public.employees, public.categories, public.suppliers,
  public.products, public.product_aliases, public.product_units, public.stock_balances,
  public.stock_movements
to authenticated;

grant select on table
  public.kiosk_devices, public.app_settings, public.app_compatibility, public.price_history,
  public.pos_update_tasks, public.stock_batches, public.count_submissions, public.adjustment_requests,
  public.applied_events, public.attendance_shifts, public.attendance_breaks, public.attendance_events,
  public.attendance_audit, public.import_jobs, public.import_rows, public.import_templates,
  public.closing_days, public.restock_lines, public.sync_commands, public.sequence_voids, public.sync_rejections
to authenticated;

grant select on public.staff_product_listing to authenticated;
revoke all on public.staff_product_listing from public, anon;

create policy locations_read on public.locations for select to authenticated
  using (app_private.is_active_admin() or app_private.is_active_staff());

create policy profiles_read on public.profiles for select to authenticated
  using (
    (auth_user_id = auth.uid() and disabled_at is null)
    or app_private.is_active_admin()
  );

create policy employees_read on public.employees for select to authenticated
  using (
    app_private.is_active_admin()
    or exists (
      select 1 from public.profiles p
      where p.id = profile_id and p.auth_user_id = auth.uid() and p.disabled_at is null
    )
  );

create policy categories_read on public.categories for select to authenticated
  using (app_private.is_active_admin() or app_private.is_active_staff());

create policy suppliers_read on public.suppliers for select to authenticated
  using (app_private.is_active_admin() or app_private.is_active_staff());

create policy products_read on public.products for select to authenticated
  using (
    app_private.is_active_admin()
    or (app_private.is_active_staff() and status = 'active')
  );

create policy aliases_read on public.product_aliases for select to authenticated
  using (app_private.is_active_admin() or app_private.is_active_staff());

create policy units_read on public.product_units for select to authenticated
  using (app_private.is_active_admin() or app_private.is_active_staff());

create policy balances_read on public.stock_balances for select to authenticated
  using (
    app_private.is_active_admin()
    or (
      app_private.is_active_staff()
      and exists (
        select 1 from public.products p
        where p.id = product_id and p.status = 'active'
      )
    )
  );

create policy movements_read on public.stock_movements for select to authenticated
  using (
    app_private.is_active_admin()
    or (
      app_private.is_active_staff()
      and exists (
        select 1 from public.products p
        where p.id = product_id and p.status = 'active'
      )
    )
  );

create policy admin_read on public.price_history for select to authenticated
  using (app_private.is_active_admin());
create policy pos_read on public.pos_update_tasks for select to authenticated
  using (app_private.is_active_admin());
create policy batches_read on public.stock_batches for select to authenticated
  using (app_private.is_active_admin());
create policy counts_read on public.count_submissions for select to authenticated
  using (app_private.is_active_admin());
create policy adjustments_read on public.adjustment_requests for select to authenticated
  using (app_private.is_active_admin());
create policy applied_read on public.applied_events for select to authenticated
  using (app_private.is_active_admin());
create policy devices_read on public.kiosk_devices for select to authenticated
  using (app_private.is_active_admin());
create policy settings_read on public.app_settings for select to authenticated
  using (app_private.is_active_admin());
create policy compatibility_read on public.app_compatibility for select to authenticated
  using (app_private.is_active_admin() or app_private.is_active_device());
create policy imports_jobs_read on public.import_jobs for select to authenticated
  using (app_private.is_active_admin());
create policy imports_rows_read on public.import_rows for select to authenticated
  using (app_private.is_active_admin());
create policy imports_templates_read on public.import_templates for select to authenticated
  using (app_private.is_active_admin());
create policy closing_read on public.closing_days for select to authenticated
  using (app_private.is_active_admin());
create policy restock_read on public.restock_lines for select to authenticated
  using (app_private.is_active_admin());
create policy commands_read on public.sync_commands for select to authenticated
  using (app_private.is_active_admin());
create policy voids_read on public.sequence_voids for select to authenticated
  using (app_private.is_active_admin());
create policy rejections_read on public.sync_rejections for select to authenticated
  using (app_private.is_active_admin());

create policy shifts_read on public.attendance_shifts for select to authenticated
  using (
    app_private.is_active_admin()
    or exists (
      select 1 from public.employees e
      join public.profiles p on p.id = e.profile_id
      where e.id = employee_id and p.auth_user_id = auth.uid() and p.disabled_at is null
    )
  );

create policy breaks_read on public.attendance_breaks for select to authenticated
  using (
    app_private.is_active_admin()
    or exists (
      select 1
      from public.attendance_shifts s
      join public.employees e on e.id = s.employee_id
      join public.profiles p on p.id = e.profile_id
      where s.id = shift_id and p.auth_user_id = auth.uid() and p.disabled_at is null
    )
  );

create policy attendance_events_read on public.attendance_events for select to authenticated
  using (
    app_private.is_active_admin()
    or exists (
      select 1 from public.employees e
      join public.profiles p on p.id = e.profile_id
      where e.id = employee_id and p.auth_user_id = auth.uid() and p.disabled_at is null
    )
  );

create policy attendance_audit_read on public.attendance_audit for select to authenticated
  using (
    app_private.is_active_admin()
    or exists (
      select 1
      from public.attendance_shifts s
      join public.employees e on e.id = s.employee_id
      join public.profiles p on p.id = e.profile_id
      where s.id = shift_id and p.auth_user_id = auth.uid() and p.disabled_at is null
    )
  );

grant all on sequence public.sku_seq to service_role;
revoke all on sequence public.sku_seq from public, anon, authenticated;

do $$
declare
  fn text;
begin
  foreach fn in array array[
    'admin_create_product(text, text, text, bigint, boolean, text)',
    'admin_update_product(uuid, text, text, text, bigint)',
    'admin_save_product(uuid, text, text, text, bigint, bigint, boolean)',
    'admin_approve_draft(uuid)',
    'admin_change_price(uuid, bigint, boolean, bigint)',
    'admin_change_cost(uuid, bigint, boolean)',
    'admin_read_cost(uuid)',
    'admin_valuation()',
    'admin_archive_product(uuid)',
    'admin_set_tracking(uuid, boolean)',
    'admin_edit_employee(uuid, text)',
    'admin_set_employee_role(uuid, text)',
    'admin_disable_employee(uuid)',
    'record_credential_rotation()',
    'admin_file_adjustment(uuid, bigint, text)',
    'admin_save_closing(date, jsonb, text)',
    'admin_restock_checkoff(uuid, boolean)',
    'admin_complete_pos_task(uuid)',
    'admin_correct_attendance(uuid, timestamptz, timestamptz, text)',
    'admin_revoke_device(uuid)',
    'admin_void_sequence(uuid, integer, bigint, text)'
  ]
  loop
    execute format('revoke all on function public.%s from public, anon', fn);
    execute format('grant execute on function public.%s to authenticated', fn);
  end loop;
end $$;
