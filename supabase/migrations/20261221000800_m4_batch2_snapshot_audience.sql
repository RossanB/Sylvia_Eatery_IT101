-- M4 Batch 2 Correction B.
-- Snapshot, apply, and completion follow the canonical adjustment_request
-- command audience. Broadcast requests stay shared. Missing or contradictory
-- audience evidence stays held. schema_version remains 1.

create or replace function app_private.adjustment_audience_kind(p_request uuid)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  command_count integer;
  broadcast_count integer;
  targeted_count integer;
begin
  select
    count(*)::integer,
    count(*) filter (where commands.audience_device_id is null)::integer,
    count(distinct commands.audience_device_id) filter (where commands.audience_device_id is not null)::integer
  into command_count, broadcast_count, targeted_count
  from public.sync_commands commands
  where commands.command_type = 'adjustment_request'
    and (
      commands.payload->>'request_id' = p_request::text
      or (
        nullif(commands.payload->>'request_id', '') is null
        and commands.payload->>'id' = p_request::text
      )
    );
  if command_count = 0 then
    return 'missing';
  end if;
  if broadcast_count > 0 and targeted_count > 0 then
    return 'contradictory';
  end if;
  if targeted_count > 1 then
    return 'contradictory';
  end if;
  if broadcast_count = command_count then
    return 'broadcast';
  end if;
  return 'targeted';
end;
$$;

create or replace function app_private.adjustment_audience_device(p_request uuid)
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select commands.audience_device_id
  from public.sync_commands commands
  where commands.command_type = 'adjustment_request'
    and commands.audience_device_id is not null
    and (
      commands.payload->>'request_id' = p_request::text
      or (
        nullif(commands.payload->>'request_id', '') is null
        and commands.payload->>'id' = p_request::text
      )
    )
  limit 1;
$$;

create or replace function app_private.adjustment_snapshot_visible(p_request uuid, p_device uuid)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  kind text := app_private.adjustment_audience_kind(p_request);
begin
  if kind = 'broadcast' then
    return true;
  end if;
  if kind = 'targeted' and app_private.adjustment_audience_device(p_request) = p_device then
    return true;
  end if;
  return false;
end;
$$;

create or replace function app_private.require_adjustment_audience(p_request uuid, p_device uuid)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  kind text := app_private.adjustment_audience_kind(p_request);
  audience uuid := app_private.adjustment_audience_device(p_request);
begin
  if kind = 'missing' then
    raise exception 'adjustment_audience_missing' using errcode = 'P0001';
  end if;
  if kind = 'contradictory' then
    raise exception 'adjustment_audience_contradictory' using errcode = 'P0001';
  end if;
  if kind = 'targeted' and audience is distinct from p_device then
    raise exception 'adjustment_audience_mismatch' using errcode = 'P0001';
  end if;
end;
$$;

create or replace function app_private.begin_adjustment_apply(
  p_request uuid,
  p_event uuid,
  p_product uuid,
  p_quantity bigint,
  p_event_type text,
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
  perform app_private.require_adjustment_audience(p_request, p_device);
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
  perform app_private.require_adjustment_audience(p_request, p_device);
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
    'adjustment_payload_invalid', 'adjustment_unapplied', 'adjustment_rejected', 'needs_baseline',
    'adjustment_audience_missing', 'adjustment_audience_contradictory', 'adjustment_audience_mismatch'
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

do $$
declare
  source text;
  begin_old text := $old$    perform app_private.begin_adjustment_apply(
      (payload->>'request_id')::uuid,
      event_id,
      (payload->>'product_id')::uuid,
      (payload->>'quantity')::bigint,
      event_type
    );$old$;
  begin_new text := $new$    perform app_private.begin_adjustment_apply(
      (payload->>'request_id')::uuid,
      event_id,
      (payload->>'product_id')::uuid,
      (payload->>'quantity')::bigint,
      event_type,
      p_device
    );$new$;
  decision_old text := $old$  elsif event_type = 'adjustment_decision' then
    if coalesce((payload->>'accepted')::boolean, false) then$old$;
  decision_new text := $new$  elsif event_type = 'adjustment_decision' then
    perform app_private.require_adjustment_audience((payload->>'request_id')::uuid, p_device);
    if coalesce((payload->>'accepted')::boolean, false) then$new$;
begin
  select pg_get_functiondef('app_private.apply_event(jsonb,uuid)'::regprocedure) into source;
  if position(begin_old in source) = 0 or position(decision_old in source) = 0 then
    raise exception 'm4 batch 2 apply_event source did not match';
  end if;
  source := replace(source, begin_old, begin_new);
  source := replace(source, decision_old, decision_new);
  execute source;
end;
$$;

drop function if exists app_private.begin_adjustment_apply(uuid, uuid, uuid, bigint, text);

create or replace function public.sync_snapshot()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((
    select jsonb_build_object(
      'device_id', device.id,
      'generation', device.generation,
      'last_applied_seq', device.last_applied_seq,
      'revoked', device.revoked_at is not null,
      'server_time', pg_catalog.now(),
      'compatibility', jsonb_build_object(
        'schema_version', compat.schema_version,
        'min_payload_version', compat.min_payload_version,
        'max_payload_version', compat.max_payload_version,
        'min_kiosk_version', compat.min_kiosk_version,
        'max_kiosk_version', compat.max_kiosk_version
      ),
      'cursor', coalesce((select max(queued.cursor) from public.sync_commands queued), 0),
      'sku_high_water', coalesce((
        select max(substring(consumed.sku from 5)::integer)
        from public.sku_consumptions consumed
        where consumed.device_id = device.id
      ), 0),
      'products', coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', products.id, 'sku', products.sku, 'name', products.name, 'status', products.status,
          'base_unit', products.base_unit, 'track_stock', products.track_stock,
          'selling_price_centavos', products.selling_price_centavos, 'barcode', products.barcode,
          'source_label', products.source_label, 'record_version', products.record_version,
          'review_note', products.review_note, 'category', categories.name
        ))
        from public.products products
        left join public.categories categories on categories.id = products.category_id
      ), '[]'::jsonb),
      'balances', coalesce((select jsonb_agg(jsonb_build_object(
        'product_id', balances.product_id, 'quantity', balances.quantity,
        'has_baseline', balances.has_baseline, 'inventory_revision', balances.inventory_revision
      )) from public.stock_balances balances), '[]'::jsonb),
      'batches', coalesce((select jsonb_agg(jsonb_build_object(
        'id', batches.id, 'product_id', batches.product_id, 'quantity', batches.quantity,
        'expires_on', batches.expires_on, 'blocked', batches.blocked, 'created_at', batches.received_at
      )) from public.stock_batches batches), '[]'::jsonb),
      'movements', coalesce((select jsonb_agg(jsonb_build_object(
        'id', movements.id, 'event_id', movements.event_id, 'product_id', movements.product_id,
        'movement_type', movements.movement_type, 'quantity', movements.quantity, 'direction', movements.direction,
        'note', movements.note, 'batch_id', movements.batch_id, 'affects_balance', movements.affects_balance,
        'created_at', movements.created_at
      )) from public.stock_movements movements), '[]'::jsonb),
      'reversals', coalesce((select jsonb_agg(jsonb_build_object(
        'original_movement_id', reversals.original_movement_id,
        'reversal_movement_id', reversals.reversal_movement_id,
        'reversal_event_id', reversals.reversal_event_id
      )) from public.stock_reversals reversals), '[]'::jsonb),
      'counts', coalesce((select jsonb_agg(jsonb_build_object(
        'id', submissions.id, 'product_id', submissions.product_id, 'counted', submissions.counted,
        'inventory_revision', submissions.inventory_revision, 'status', submissions.status,
        'batch_id', submissions.batch_id, 'submitter_id', submissions.submitter_profile_id,
        'reviewer_id', submissions.reviewer_profile_id, 'decided_at', submissions.decided_at,
        'origin_event_id', submissions.origin_event_id,
        'movement_id', (
          select movements.id from public.stock_movements movements
          where movements.event_id = submissions.origin_event_id
          order by movements.created_at
          limit 1
        ),
        'created_at', submissions.created_at, 'reason', submissions.decision_reason,
        'confirm_zero', null
      )) from public.count_submissions submissions), '[]'::jsonb),
      'costs', coalesce((select jsonb_agg(jsonb_build_object(
        'product_id', costs.product_id, 'cost_centavos', costs.cost_centavos
      )) from public.product_costs costs), '[]'::jsonb),
      'cost_history', coalesce((select jsonb_agg(jsonb_build_object(
        'id', history.id, 'product_id', history.product_id, 'old_centavos', history.old_centavos,
        'new_centavos', history.new_centavos, 'actor_id', history.actor_profile_id, 'created_at', history.changed_at
      )) from public.cost_history history), '[]'::jsonb),
      'price_history', coalesce((select jsonb_agg(jsonb_build_object(
        'id', history.event_id, 'product_id', history.product_id, 'old_centavos', history.old_centavos,
        'new_centavos', history.new_centavos, 'actor_id', history.actor_profile_id, 'created_at', history.changed_at
      )) from public.price_history history), '[]'::jsonb),
      'shifts', coalesce((select jsonb_agg(jsonb_build_object(
        'id', shifts.id, 'employee_id', shifts.employee_id, 'clock_in', shifts.clock_in_at,
        'clock_out', shifts.clock_out_at, 'record_version', shifts.record_version
      )) from public.attendance_shifts shifts), '[]'::jsonb),
      'breaks', coalesce((select jsonb_agg(jsonb_build_object(
        'id', breaks.id, 'shift_id', breaks.shift_id, 'started_at', breaks.started_at, 'ended_at', breaks.ended_at
      )) from public.attendance_breaks breaks), '[]'::jsonb),
      'attendance_events', coalesce((select jsonb_agg(jsonb_build_object(
        'id', events.id, 'shift_id', events.shift_id, 'employee_id', events.employee_id,
        'event_type', events.event_type, 'occurred_at', events.occurred_at
      )) from public.attendance_events events), '[]'::jsonb),
      'corrections', coalesce((select jsonb_agg(jsonb_build_object(
        'id', audit.id, 'shift_id', audit.shift_id, 'reason', audit.reason,
        'previous_clock_in', audit.original_clock_in, 'previous_clock_out', audit.original_clock_out,
        'created_at', audit.created_at
      )) from public.attendance_audit audit), '[]'::jsonb),
      'employees', coalesce((select jsonb_agg(jsonb_build_object(
        'employee_id', employees.id, 'profile_id', profiles.id, 'display_name', profiles.display_name,
        'role', profiles.role, 'disabled', profiles.disabled_at is not null, 'credential_epoch', profiles.credential_epoch
      )) from public.employees employees join public.profiles profiles on profiles.id = employees.profile_id), '[]'::jsonb),
      'settings', (select jsonb_build_object(
        'session_hours', settings.session_hours, 'missing_clock_out_hours', settings.missing_clock_out_hours,
        'offline_verifier_days', settings.offline_verifier_days
      ) from public.app_settings settings where settings.id = 1),
      'pos_tasks', coalesce((select jsonb_agg(jsonb_build_object(
        'id', tasks.id, 'product_id', tasks.product_id, 'status', tasks.status
      )) from public.pos_update_tasks tasks), '[]'::jsonb),
      'adjustments', coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', requests.id, 'product_id', requests.product_id, 'quantity_delta', requests.quantity_delta,
          'note', requests.note, 'status', requests.status,
          'audience_device_id', case
            when app_private.adjustment_audience_kind(requests.id) = 'targeted'
              then app_private.adjustment_audience_device(requests.id)
            else null
          end
        ))
        from public.adjustment_requests requests
        where app_private.adjustment_snapshot_visible(requests.id, device.id)
      ), '[]'::jsonb),
      'leases', coalesce((select jsonb_agg(jsonb_build_object(
        'id', leases.id, 'device_id', leases.device_id, 'range_start', leases.range_start, 'range_end', leases.range_end,
        'generation', leases.generation, 'synthetic', leases.synthetic
      )) from public.sku_leases leases where leases.device_id = device.id and leases.generation = device.generation), '[]'::jsonb),
      'consumptions', coalesce((select jsonb_agg(jsonb_build_object(
        'sku', consumed.sku, 'product_id', consumed.product_id
      )) from public.sku_consumptions consumed where consumed.device_id = device.id), '[]'::jsonb)
    )
    from public.kiosk_devices device
    cross join public.app_compatibility compat
    where device.auth_user_id = auth.uid()
      and device.revoked_at is null
      and device.device_class = 'windows_kiosk'
      and device.activation_state = 'active'
      and compat.id = 1
  ), jsonb_build_object('error', 'device_unauthorized'));
$$;

revoke all on function app_private.adjustment_audience_kind(uuid) from public, anon, authenticated;
revoke all on function app_private.adjustment_audience_device(uuid) from public, anon, authenticated;
revoke all on function app_private.adjustment_snapshot_visible(uuid, uuid) from public, anon, authenticated;
revoke all on function app_private.require_adjustment_audience(uuid, uuid) from public, anon, authenticated;
revoke all on function app_private.begin_adjustment_apply(uuid, uuid, uuid, bigint, text, uuid) from public, anon, authenticated;
revoke all on function app_private.finish_adjustment_apply(uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function app_private.record_stock_conflict(jsonb, uuid, text, text) from public, anon, authenticated;
