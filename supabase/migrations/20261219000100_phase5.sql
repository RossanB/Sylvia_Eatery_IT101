alter table public.restock_lines add column record_version bigint not null default 1 check (record_version >= 1);
alter table public.closing_days add column record_version bigint not null default 1 check (record_version >= 1);

create or replace function app_private.require_actor(p_actor uuid, p_type text)
returns public.profiles
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor public.profiles;
  staff_ok boolean;
begin
  select * into actor from public.profiles where id = p_actor;
  if actor.id is null or actor.disabled_at is not null then
    raise exception 'actor_disabled' using errcode = 'P0001';
  end if;
  staff_ok := p_type in (
    'stock_receipt', 'stock_damage', 'stock_spoilage', 'stock_opening', 'stock_count_adjustment',
    'attendance_clock_in', 'attendance_clock_out', 'attendance_break_start', 'attendance_break_end'
  );
  if actor.role = 'staff' and not staff_ok then
    raise exception 'forbidden_event' using errcode = 'P0001';
  end if;
  return actor;
end;
$$;

create or replace function public.admin_restock_checkoff(p_product_id uuid, p_purchased boolean)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_version bigint;
begin
  perform app_private.begin_operation();
  perform app_private.require_active_admin();
  select record_version into current_version from public.restock_lines where product_id = p_product_id;
  insert into public.restock_lines (product_id, purchased, record_version)
  values (p_product_id, p_purchased, 1)
  on conflict (product_id) do update
  set purchased = excluded.purchased,
      record_version = public.restock_lines.record_version + 1,
      updated_at = pg_catalog.now();
  perform app_private.enqueue_command(
    'restock_checkoff',
    jsonb_build_object(
      'representation', 'versioned_patch',
      'payload_version', 1,
      'operation_id', app_private.current_operation(),
      'product_id', p_product_id,
      'purchased', p_purchased,
      'base_version', current_version,
      'record_version', coalesce(current_version, 0) + 1
    ),
    current_version,
    1
  );
  return jsonb_build_object('ok', true);
end;
$$;

create function app_private.apply_kiosk_restock(payload jsonb, base_version bigint)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_product uuid := (payload->>'product_id')::uuid;
  current_version bigint;
  target bigint := case when payload ? 'target_quantity' then nullif(payload->>'target_quantity', '')::bigint else null end;
begin
  if target_product is null then
    raise exception 'invalid_event' using errcode = 'P0001';
  end if;
  select lines.record_version into current_version from public.restock_lines lines where lines.product_id = target_product;
  if current_version is not null and base_version is distinct from current_version then
    raise exception 'version_conflict' using errcode = 'P0001';
  end if;
  if target is not null and (target <= 0 or target >= 1000000000) then
    raise exception 'invalid_event' using errcode = 'P0001';
  end if;
  insert into public.restock_lines (product_id, purchased, target_quantity, record_version)
  values (
    target_product,
    coalesce((payload->>'purchased')::boolean, false),
    target,
    coalesce(current_version, 0) + 1
  )
  on conflict (product_id) do update
  set purchased = coalesce((payload->>'purchased')::boolean, public.restock_lines.purchased),
      target_quantity = case when payload ? 'target_quantity' then target else public.restock_lines.target_quantity end,
      record_version = public.restock_lines.record_version + 1,
      updated_at = pg_catalog.now();
end;
$$;

create function public.admin_review_import_row(p_row_id uuid, p_action text, p_product_id uuid default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  row public.import_rows;
begin
  perform app_private.begin_operation();
  perform app_private.require_active_admin();
  if p_action not in ('approve', 'link', 'reject') then
    raise exception 'invalid_review' using errcode = 'P0001';
  end if;
  select * into row from public.import_rows where id = p_row_id;
  if row.id is null or row.review_status <> 'pending' then
    raise exception 'missing_row' using errcode = 'P0001';
  end if;
  update public.import_rows set review_status = p_action where id = p_row_id;
  perform app_private.enqueue_command(
    'import_row_reviewed',
    jsonb_build_object(
      'representation', 'versioned_patch',
      'payload_version', 1,
      'operation_id', app_private.current_operation(),
      'row_id', p_row_id,
      'action', p_action,
      'product_id', p_product_id,
      'import_type', row.raw->>'import_type',
      'source_name', row.raw->>'source_name',
      'row_number', row.raw->>'row_number',
      'match_status', row.raw->>'match_status',
      'draft_id', row.raw->>'draft_id',
      'source_key', row.raw->>'source_key',
      'original_name', row.raw->>'original_name',
      'barcode', row.raw->>'barcode',
      'code', row.raw->>'code',
      'suggested_category', row.raw->>'suggested_category'
    ),
    null,
    1
  );
  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function public.admin_review_import_row(uuid, text, uuid) from public, anon;
grant execute on function public.admin_review_import_row(uuid, text, uuid) to authenticated;

do $$
declare
  source text;
  closing_old text := $old$insert into public.closing_days (business_date, day_status, sync_status, checklist)
    values ((payload->>'business_date')::date, coalesce(payload->>'day_status', 'open'), 'unsynced', coalesce(payload->'checklist', '{}'::jsonb))
    on conflict (business_date) do update
    set day_status = excluded.day_status, checklist = excluded.checklist, updated_at = pg_catalog.now();$old$;
  closing_new text := $new$if nullif(p_event->>'base_version', '') is not null
       and exists (
         select 1 from public.closing_days
         where business_date = (payload->>'business_date')::date
           and record_version is distinct from (p_event->>'base_version')::bigint
       ) then
      raise exception 'version_conflict' using errcode = 'P0001';
    end if;
    insert into public.closing_days (business_date, day_status, sync_status, checklist, record_version)
    values (
      (payload->>'business_date')::date,
      coalesce(payload->>'day_status', 'open'),
      'synced',
      coalesce(payload->'checklist', '{}'::jsonb),
      coalesce((p_event->>'base_version')::bigint, 0) + 1
    )
    on conflict (business_date) do update
    set day_status = excluded.day_status,
        checklist = excluded.checklist,
        sync_status = 'synced',
        record_version = public.closing_days.record_version + 1,
        updated_at = pg_catalog.now();$new$;
  restock_old text := $old$raise exception 'unsupported_event' using errcode = 'P0001';$old$;
  restock_new text := $new$if event_type = 'restock_checkoff' then
      perform app_private.apply_kiosk_restock(payload, nullif(p_event->>'base_version', '')::bigint);
    else
      raise exception 'unsupported_event' using errcode = 'P0001';
    end if;$new$;
begin
  select pg_get_functiondef('app_private.apply_event(jsonb,uuid)'::regprocedure) into source;
  if position(closing_old in source) = 0 or position(restock_old in source) = 0 then
    raise exception 'phase5 apply_event source did not match';
  end if;
  source := replace(source, closing_old, closing_new);
  source := replace(source, restock_old, restock_new);
  execute source;
end;
$$;
