-- Canonical event text matches PostgreSQL jsonb text. PostgREST starts a
-- read-committed transaction before an RPC, so the client cannot set
-- repeatable read first. sync_snapshot is one SQL statement, and that
-- statement is the snapshot.

create or replace function app_private.canonical_event_text(p_event jsonb)
returns text
language sql
immutable
set search_path = ''
as $$
  select (jsonb_build_object(
    'event_id', p_event->>'event_id',
    'type', p_event->>'type',
    'actor_profile_id', p_event->>'actor_profile_id',
    'device_id', p_event->>'device_id',
    'generation', p_event->'generation',
    'device_seq', p_event->'device_seq',
    'payload_version', p_event->'payload_version',
    'schema_version', p_event->'schema_version',
    'base_version', p_event->'base_version',
    'created_at', p_event->>'created_at',
    'payload', p_event->'payload'
  ))::text;
$$;

create or replace function app_private.payload_hash(p_event jsonb)
returns text
language sql
immutable
set search_path = ''
as $$
  select encode(extensions.digest(pg_catalog.convert_to(app_private.canonical_event_text(p_event), 'UTF8'), 'sha256'), 'hex');
$$;

revoke all on function app_private.canonical_event_text(jsonb) from public, anon, authenticated;
revoke all on function app_private.payload_hash(jsonb) from public, anon, authenticated;

drop function public.sync_snapshot();

create function public.sync_snapshot()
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
      'adjustments', coalesce((select jsonb_agg(jsonb_build_object(
        'id', requests.id, 'product_id', requests.product_id, 'quantity_delta', requests.quantity_delta,
        'note', requests.note, 'status', requests.status
      )) from public.adjustment_requests requests), '[]'::jsonb),
      'leases', coalesce((select jsonb_agg(jsonb_build_object(
        'id', leases.id, 'device_id', leases.device_id, 'range_start', leases.range_start, 'range_end', leases.range_end,
        'generation', leases.generation, 'synthetic', leases.synthetic
      )) from public.sku_leases leases where leases.device_id = device.id), '[]'::jsonb),
      'consumptions', coalesce((select jsonb_agg(jsonb_build_object(
        'sku', consumed.sku, 'product_id', consumed.product_id
      )) from public.sku_consumptions consumed where consumed.device_id = device.id), '[]'::jsonb)
    )
    from public.kiosk_devices device
    cross join public.app_compatibility compat
    where device.auth_user_id = auth.uid()
      and device.revoked_at is null
      and compat.id = 1
  ), jsonb_build_object('error', 'device_unauthorized'));
$$;

create or replace function public.sync_report(p_report jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  device public.kiosk_devices;
  compat public.app_compatibility;
  item jsonb;
  local_generation integer := (p_report->>'generation')::integer;
  local_applied bigint := coalesce((p_report->>'last_applied_seq')::bigint, 0);
  already jsonb := '[]'::jsonb;
  voided jsonb := '[]'::jsonb;
  expected bigint;
  high_water integer;
begin
  device := app_private.require_device();
  select * into compat from public.app_compatibility where id = 1;
  select coalesce(max(substring(consumed.sku from 5)::integer), 0) into high_water
  from public.sku_consumptions consumed
  where consumed.device_id = device.id;
  if (p_report->>'schema_version')::integer is distinct from compat.schema_version then
    return jsonb_build_object('status', 'incompatible', 'reason', 'schema_version', 'generation', device.generation);
  end if;
  if local_generation is distinct from device.generation then
    return jsonb_build_object('status', 'hold', 'reason', 'stale_generation', 'generation', device.generation, 'last_applied_seq', device.last_applied_seq, 'sku_high_water', high_water);
  end if;
  if local_applied > device.last_applied_seq then
    return jsonb_build_object('status', 'hold', 'reason', 'missing_history', 'generation', device.generation, 'last_applied_seq', device.last_applied_seq, 'sku_high_water', high_water);
  end if;
  expected := local_applied;
  for item in select value from jsonb_array_elements(coalesce(p_report->'pending', '[]'::jsonb)) order by (value->>'device_seq')::bigint loop
    expected := expected + 1;
    if (item->>'device_seq')::bigint is distinct from expected then
      return jsonb_build_object('status', 'hold', 'reason', 'missing_history', 'generation', device.generation, 'last_applied_seq', device.last_applied_seq, 'sku_high_water', high_water);
    end if;
    if expected > device.last_applied_seq then
      continue;
    end if;
    if exists (
      select 1 from public.sequence_voids voids
      where voids.device_id = device.id and voids.generation = device.generation
        and voids.device_seq = expected and voids.rejected_event_id = (item->>'event_id')::uuid
        and voids.payload_hash = item->>'payload_hash'
    ) then
      voided := voided || jsonb_build_array(item->>'event_id');
    elsif exists (
      select 1 from public.sequence_voids voids
      where voids.device_id = device.id and voids.generation = device.generation and voids.device_seq = expected
    ) then
      return jsonb_build_object('status', 'hold', 'reason', 'payload_conflict', 'generation', device.generation, 'last_applied_seq', device.last_applied_seq, 'sku_high_water', high_water);
    elsif exists (
      select 1 from public.applied_events applied
      where applied.device_id = device.id and applied.generation = device.generation
        and applied.device_seq = expected and applied.event_id = (item->>'event_id')::uuid
        and applied.payload_hash = item->>'payload_hash' and applied.result = 'applied'
    ) then
      already := already || jsonb_build_array(item->>'event_id');
    elsif exists (
      select 1 from public.applied_events applied
      where applied.device_id = device.id and applied.generation = device.generation
        and applied.device_seq = expected and applied.event_id = (item->>'event_id')::uuid
    ) then
      return jsonb_build_object('status', 'hold', 'reason', 'payload_conflict', 'generation', device.generation, 'last_applied_seq', device.last_applied_seq, 'sku_high_water', high_water);
    elsif exists (
      select 1 from public.applied_events applied
      where applied.device_id = device.id and applied.generation = device.generation and applied.device_seq = expected
    ) then
      return jsonb_build_object('status', 'hold', 'reason', 'sequence_conflict', 'generation', device.generation, 'last_applied_seq', device.last_applied_seq, 'sku_high_water', high_water);
    else
      return jsonb_build_object('status', 'hold', 'reason', 'missing_history', 'generation', device.generation, 'last_applied_seq', device.last_applied_seq, 'sku_high_water', high_water);
    end if;
  end loop;
  if expected < device.last_applied_seq then
    return jsonb_build_object('status', 'hold', 'reason', 'missing_history', 'generation', device.generation, 'last_applied_seq', device.last_applied_seq, 'sku_high_water', high_water);
  end if;
  return jsonb_build_object(
    'status', 'healthy', 'generation', device.generation, 'last_applied_seq', device.last_applied_seq,
    'sku_high_water', high_water, 'already_applied', already, 'voided', voided, 'server_time', pg_catalog.now()
  );
end;
$$;

create or replace function public.sync_pull(p_cursor bigint)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  device public.kiosk_devices;
  command_rows jsonb;
  compat public.app_compatibility;
begin
  device := app_private.require_device();
  select * into compat from public.app_compatibility where id = 1;
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', queued.id,
    'cursor', queued.cursor,
    'command_type', queued.command_type,
    'payload', queued.payload,
    'base_version', queued.base_version,
    'payload_version', queued.payload_version,
    'created_at', queued.created_at
  ) order by queued.cursor), '[]'::jsonb)
  into command_rows
  from public.sync_commands queued
  where queued.cursor > coalesce(p_cursor, 0);
  return jsonb_build_object(
    'device_id', device.id,
    'generation', device.generation,
    'commands', command_rows,
    'schema_version', compat.schema_version,
    'min_payload_version', compat.min_payload_version,
    'max_payload_version', compat.max_payload_version,
    'min_kiosk_version', compat.min_kiosk_version,
    'max_kiosk_version', compat.max_kiosk_version,
    'server_time', pg_catalog.now()
  );
end;
$$;

create or replace function public.sync_issue_lease(p_size integer default 100)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  device public.kiosk_devices;
  lease public.sku_leases;
  size integer := least(greatest(coalesce(p_size, 100), 1), 1000);
  start_at integer;
  end_at integer;
  consumed jsonb;
begin
  device := app_private.require_device();
  lock table public.sku_leases in share row exclusive mode;
  select leases.* into lease
  from public.sku_leases leases
  where leases.device_id = device.id and leases.generation = device.generation
  order by leases.range_start desc
  limit 1;
  if lease.id is not null and exists (
    select 1
    from generate_series(lease.range_start, lease.range_end) as number
    where not exists (
      select 1 from public.sku_consumptions consumed
      where substring(consumed.sku from 5)::integer = number
    )
    and not exists (
      select 1 from public.products products
      where products.sku is not null and substring(products.sku from 5)::integer = number
    )
  ) then
    select coalesce(jsonb_agg(jsonb_build_object(
      'sku', consumed.sku, 'product_id', consumed.product_id,
      'generation', consumed.generation, 'lease_id', consumed.lease_id
    )), '[]'::jsonb) into consumed
    from public.sku_consumptions consumed
    where consumed.lease_id = lease.id;
    return jsonb_build_object(
      'id', lease.id, 'device_id', lease.device_id, 'range_start', lease.range_start, 'range_end', lease.range_end,
      'generation', lease.generation, 'consumed', consumed
    );
  end if;
  start_at := 1;
  loop
    if start_at between 90000 and 90999 then
      start_at := 91000;
    end if;
    end_at := start_at + size - 1;
    if end_at > 99999 then
      raise exception 'sku_exhausted' using errcode = 'P0001';
    end if;
    exit when not exists (
      select 1 from public.sku_leases other
      where start_at <= other.range_end and other.range_start <= end_at
    ) and not exists (
      select 1 from public.sku_consumptions consumed
      where substring(consumed.sku from 5)::integer between start_at and end_at
    ) and not exists (
      select 1 from public.products products
      where products.sku is not null and substring(products.sku from 5)::integer between start_at and end_at
    );
    start_at := end_at + 1;
  end loop;
  insert into public.sku_leases (device_id, generation, range_start, range_end, synthetic)
  values (device.id, device.generation, start_at, end_at, false)
  returning * into lease;
  return jsonb_build_object(
    'id', lease.id, 'device_id', lease.device_id, 'range_start', lease.range_start, 'range_end', lease.range_end,
    'generation', lease.generation, 'consumed', '[]'::jsonb
  );
end;
$$;

revoke all on function public.sync_snapshot() from public, anon;
revoke all on function public.sync_report(jsonb) from public, anon;
revoke all on function public.sync_pull(bigint) from public, anon;
revoke all on function public.sync_issue_lease(integer) from public, anon;
grant execute on function public.sync_snapshot() to authenticated;
grant execute on function public.sync_report(jsonb) to authenticated;
grant execute on function public.sync_pull(bigint) to authenticated;
grant execute on function public.sync_issue_lease(integer) to authenticated;
