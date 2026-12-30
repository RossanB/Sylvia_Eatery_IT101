-- M4 Batch 2 Correction A.
-- A named adjustment may bind only after an established baseline and a real
-- balance-changing movement. Ordinary pre-baseline history stays allowed.
-- schema_version remains 1.

create or replace function app_private.begin_adjustment_apply(
  p_request uuid,
  p_event uuid,
  p_product uuid,
  p_quantity bigint,
  p_event_type text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  request_row public.adjustment_requests;
  balance public.stock_balances;
  inbound boolean := p_event_type in ('stock_receipt', 'stock_production');
  outbound boolean := p_event_type in (
    'stock_damage', 'stock_spoilage', 'stock_supplier_return', 'stock_manual_removal'
  );
begin
  select * into request_row
  from public.adjustment_requests
  where id = p_request
  for update;
  if request_row.id is null then
    raise exception 'missing_request' using errcode = 'P0001';
  end if;
  if request_row.product_id is distinct from p_product then
    raise exception 'adjustment_product_mismatch' using errcode = 'P0001';
  end if;
  if request_row.applied_event_id is not null and request_row.applied_event_id is distinct from p_event then
    raise exception 'adjustment_already_applied' using errcode = 'P0001';
  end if;
  if request_row.status = 'rejected' then
    raise exception 'adjustment_rejected' using errcode = 'P0001';
  end if;
  if request_row.status = 'accepted' and request_row.applied_event_id is null then
    raise exception 'adjustment_unapplied' using errcode = 'P0001';
  end if;
  if p_quantity is null or p_quantity <= 0 then
    raise exception 'adjustment_quantity_mismatch' using errcode = 'P0001';
  end if;
  if request_row.quantity_delta > 0 then
    if not inbound then
      raise exception 'adjustment_direction_mismatch' using errcode = 'P0001';
    end if;
    if p_quantity is distinct from request_row.quantity_delta then
      raise exception 'adjustment_quantity_mismatch' using errcode = 'P0001';
    end if;
  elsif request_row.quantity_delta < 0 then
    if not outbound then
      raise exception 'adjustment_direction_mismatch' using errcode = 'P0001';
    end if;
    if p_quantity is distinct from (- request_row.quantity_delta) then
      raise exception 'adjustment_quantity_mismatch' using errcode = 'P0001';
    end if;
  else
    raise exception 'adjustment_quantity_mismatch' using errcode = 'P0001';
  end if;
  balance := app_private.lock_balance(p_product);
  if not balance.has_baseline or balance.quantity is null then
    raise exception 'needs_baseline' using errcode = 'P0001';
  end if;
end;
$$;

create or replace function app_private.finish_adjustment_apply(
  p_request uuid,
  p_event uuid,
  p_device uuid
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  request_row public.adjustment_requests;
  balance public.stock_balances;
begin
  select * into request_row
  from public.adjustment_requests
  where id = p_request
  for update;
  if request_row.id is null then
    raise exception 'missing_request' using errcode = 'P0001';
  end if;
  if request_row.status = 'rejected' then
    raise exception 'adjustment_rejected' using errcode = 'P0001';
  end if;
  if request_row.applied_event_id is not null and request_row.applied_event_id is distinct from p_event then
    raise exception 'adjustment_already_applied' using errcode = 'P0001';
  end if;
  select * into balance
  from public.stock_balances
  where product_id = request_row.product_id;
  if balance.product_id is null or not balance.has_baseline or balance.quantity is null then
    raise exception 'needs_baseline' using errcode = 'P0001';
  end if;
  if not exists (
    select 1
    from public.stock_movements movements
    where movements.event_id = p_event
      and movements.product_id = request_row.product_id
      and movements.affects_balance
  ) then
    raise exception 'needs_baseline' using errcode = 'P0001';
  end if;
  update public.adjustment_requests
  set status = 'accepted',
      applied_event_id = p_event,
      applied_device_id = p_device,
      applied_at = pg_catalog.now()
  where id = p_request
    and (applied_event_id is null or applied_event_id = p_event);
  if not found then
    raise exception 'adjustment_already_applied' using errcode = 'P0001';
  end if;
end;
$$;

create or replace function app_private.record_stock_conflict(
  p_event jsonb,
  p_device uuid,
  p_hash text,
  p_reason text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  payload jsonb := p_event->'payload';
  product uuid := nullif(payload->>'product_id', '')::uuid;
  batch uuid := nullif(payload->>'batch_id', '')::uuid;
  requested bigint := coalesce((payload->>'quantity')::bigint, (payload->>'counted')::bigint);
  cloud_qty bigint;
  revision bigint;
begin
  if p_reason not in (
    'batch_cannot_absorb', 'stale_revision', 'second_opening', 'adjustment_already_applied',
    'adjustment_quantity_mismatch', 'adjustment_direction_mismatch', 'adjustment_product_mismatch',
    'adjustment_payload_invalid', 'adjustment_unapplied', 'adjustment_rejected', 'needs_baseline'
  ) then
    return;
  end if;
  if product is not null then
    select quantity, inventory_revision into cloud_qty, revision
    from public.stock_balances
    where product_id = product;
  end if;
  insert into public.stock_conflicts (
    event_id, device_id, generation, device_seq, payload_hash, product_id, batch_id,
    requested_quantity, cloud_quantity, inventory_revision, reason,
    original_quantity, original_product_id, original_reason, original_payload_hash
  ) values (
    (p_event->>'event_id')::uuid,
    p_device,
    (p_event->>'generation')::integer,
    (p_event->>'device_seq')::bigint,
    p_hash,
    product,
    batch,
    requested,
    cloud_qty,
    revision,
    p_reason,
    requested,
    product,
    p_reason,
    p_hash
  )
  on conflict (event_id) where status = 'open' do update
  set cloud_quantity = excluded.cloud_quantity,
      inventory_revision = excluded.inventory_revision;
end;
$$;

revoke all on function app_private.begin_adjustment_apply(uuid, uuid, uuid, bigint, text) from public, anon, authenticated;
revoke all on function app_private.finish_adjustment_apply(uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function app_private.record_stock_conflict(jsonb, uuid, text, text) from public, anon, authenticated;
