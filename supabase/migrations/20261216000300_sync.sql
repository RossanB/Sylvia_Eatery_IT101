-- Device sync and stock apply. Original clock events and stock quantities change
-- only in this path. Browser sessions have no EXECUTE grant on the helpers.
-- A rejected event does not insert applied_events and does not advance the sequence.
-- Fencing failures raise and roll back the whole push.

create function app_private.require_device()
returns public.kiosk_devices
language plpgsql
security definer
set search_path = ''
as $$
declare
  device public.kiosk_devices;
begin
  select * into device
  from public.kiosk_devices
  where auth_user_id = auth.uid()
  for update;
  if device.id is null or device.revoked_at is not null then
    raise exception 'device_unauthorized' using errcode = '42501';
  end if;
  return device;
end;
$$;

create function app_private.payload_hash(p_event jsonb)
returns text
language sql
immutable
set search_path = ''
as $$
  select encode(extensions.digest(pg_catalog.convert_to((jsonb_build_object(
    'event_id', p_event->>'event_id',
    'type', p_event->>'type',
    'actor_profile_id', p_event->>'actor_profile_id',
    'device_id', p_event->>'device_id',
    'generation', p_event->'generation',
    'device_seq', p_event->'device_seq',
    'payload_version', p_event->'payload_version',
    'schema_version', p_event->'schema_version',
    'base_version', p_event->'base_version',
    'payload', p_event->'payload'
  ))::text, 'UTF8'), 'sha256'), 'hex');
$$;

create function app_private.require_actor(p_actor uuid, p_type text)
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
    'attendance_clock_in', 'attendance_clock_out', 'attendance_break_start', 'attendance_break_end',
    'import_job_staged', 'import_row_staged'
  );
  if actor.role = 'staff' and not staff_ok then
    raise exception 'forbidden_event' using errcode = 'P0001';
  end if;
  return actor;
end;
$$;

create function app_private.lock_balance(p_product uuid)
returns public.stock_balances
language plpgsql
security definer
set search_path = ''
as $$
declare
  row public.stock_balances;
begin
  perform set_config('app.stock_write', 'on', true);
  select * into row from public.stock_balances where product_id = p_product for update;
  if row.product_id is null then
    raise exception 'missing_product' using errcode = 'P0001';
  end if;
  return row;
end;
$$;

create function app_private.ensure_tracked(p_product uuid)
returns public.products
language plpgsql
security definer
set search_path = ''
as $$
declare
  row public.products;
begin
  select * into row from public.products where id = p_product for update;
  if row.id is null then
    raise exception 'missing_product' using errcode = 'P0001';
  end if;
  if row.status <> 'active' then
    raise exception 'archived_product' using errcode = 'P0001';
  end if;
  if not row.track_stock then
    raise exception 'tracking_off' using errcode = 'P0001';
  end if;
  return row;
end;
$$;

create function app_private.apply_inbound(
  p_event_id uuid,
  p_product uuid,
  p_quantity bigint,
  p_note text,
  p_expires date,
  p_type text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  balance public.stock_balances;
  batch_id uuid;
begin
  if p_quantity is null or p_quantity <= 0 or p_quantity >= 1000000000 then
    raise exception 'bad_quantity' using errcode = 'P0001';
  end if;
  perform app_private.ensure_tracked(p_product);
  balance := app_private.lock_balance(p_product);
  if balance.has_baseline then
    insert into public.stock_batches (product_id, quantity, expires_on)
    values (p_product, p_quantity, p_expires)
    returning id into batch_id;
    update public.stock_balances
    set quantity = quantity + p_quantity,
        inventory_revision = inventory_revision + 1
    where product_id = p_product;
    insert into public.stock_movements (product_id, event_id, movement_type, quantity, direction, note, batch_id, affects_balance)
    values (p_product, p_event_id, p_type, p_quantity, 'in', p_note, batch_id, true);
  else
    insert into public.stock_movements (product_id, event_id, movement_type, quantity, direction, note, affects_balance)
    values (p_product, p_event_id, p_type, p_quantity, 'in', p_note, false);
  end if;
end;
$$;

create function app_private.pick_batch(p_product uuid, p_quantity bigint, p_explicit uuid, p_allow_expired boolean)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  chosen uuid;
  today date := (timezone('Asia/Manila', pg_catalog.now()))::date;
begin
  if p_explicit is not null then
    select id into chosen
    from public.stock_batches
    where id = p_explicit and product_id = p_product and quantity >= p_quantity
    for update;
    if chosen is null then
      raise exception 'batch_cannot_absorb' using errcode = 'P0001';
    end if;
    if not p_allow_expired and exists (
      select 1 from public.stock_batches
      where id = chosen and expires_on is not null and expires_on < today
    ) then
      raise exception 'expired_batch' using errcode = 'P0001';
    end if;
    return chosen;
  end if;
  select id into chosen
  from public.stock_batches
  where product_id = p_product
    and quantity >= p_quantity
    and not blocked
    and (expires_on is null or expires_on >= today)
  order by expires_on asc nulls last, received_at asc, id asc
  limit 1
  for update;
  if chosen is null then
    raise exception 'batch_cannot_absorb' using errcode = 'P0001';
  end if;
  return chosen;
end;
$$;

create function app_private.apply_outbound(
  p_event_id uuid,
  p_product uuid,
  p_quantity bigint,
  p_note text,
  p_type text,
  p_batch uuid
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  balance public.stock_balances;
  chosen uuid;
begin
  if p_quantity is null or p_quantity <= 0 or p_quantity >= 1000000000 then
    raise exception 'bad_quantity' using errcode = 'P0001';
  end if;
  perform app_private.ensure_tracked(p_product);
  balance := app_private.lock_balance(p_product);
  if not balance.has_baseline then
    if p_type in ('stock_supplier_return', 'stock_manual_removal') then
      raise exception 'needs_baseline' using errcode = 'P0001';
    end if;
    insert into public.stock_movements (product_id, event_id, movement_type, quantity, direction, note, affects_balance)
    values (p_product, p_event_id, p_type, p_quantity, 'out', p_note, false);
    return;
  end if;
  chosen := app_private.pick_batch(p_product, p_quantity, p_batch, p_type = 'stock_spoilage');
  update public.stock_batches set quantity = quantity - p_quantity where id = chosen;
  update public.stock_balances
  set quantity = quantity - p_quantity,
      inventory_revision = inventory_revision + 1
  where product_id = p_product;
  insert into public.stock_movements (product_id, event_id, movement_type, quantity, direction, note, batch_id, affects_balance)
  values (p_product, p_event_id, p_type, p_quantity, 'out', p_note, chosen, true);
end;
$$;

create function app_private.apply_opening(p_event_id uuid, p_payload jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_product uuid := (p_payload->>'product_id')::uuid;
  counted bigint := (p_payload->>'counted')::bigint;
  balance public.stock_balances;
begin
  if counted is null or counted < 0 or counted >= 1000000000 then
    raise exception 'bad_quantity' using errcode = 'P0001';
  end if;
  if counted = 0 and coalesce((p_payload->>'confirm_zero')::boolean, false) is not true then
    raise exception 'confirm_zero' using errcode = 'P0001';
  end if;
  perform app_private.ensure_tracked(target_product);
  balance := app_private.lock_balance(target_product);
  if balance.has_baseline then
    raise exception 'second_opening' using errcode = 'P0001';
  end if;
  update public.stock_balances balances
  set quantity = counted, has_baseline = true, inventory_revision = balances.inventory_revision + 1
  where balances.product_id = target_product;
  insert into public.stock_batches (product_id, quantity) values (target_product, counted);
  insert into public.stock_movements (product_id, event_id, movement_type, quantity, direction, note, affects_balance)
  values (target_product, p_event_id, 'stock_opening', counted, 'set', 'Opening count', true);
end;
$$;

create function app_private.apply_count(p_event_id uuid, p_payload jsonb, p_actor public.profiles)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_product uuid := (p_payload->>'product_id')::uuid;
  counted bigint := (p_payload->>'counted')::bigint;
  revision bigint := (p_payload->>'inventory_revision')::bigint;
  target_batch uuid := nullif(p_payload->>'batch_id', '')::uuid;
  balance public.stock_balances;
  delta bigint;
begin
  if counted is null or counted < 0 or counted >= 1000000000 then
    raise exception 'bad_quantity' using errcode = 'P0001';
  end if;
  if counted = 0 and coalesce((p_payload->>'confirm_zero')::boolean, false) is not true then
    raise exception 'confirm_zero' using errcode = 'P0001';
  end if;
  perform app_private.ensure_tracked(target_product);
  balance := app_private.lock_balance(target_product);
  if not balance.has_baseline then
    raise exception 'needs_baseline' using errcode = 'P0001';
  end if;
  if revision is distinct from balance.inventory_revision then
    raise exception 'stale_revision' using errcode = 'P0001';
  end if;
  if counted = balance.quantity then
    insert into public.stock_movements (product_id, event_id, movement_type, quantity, direction, note, affects_balance)
    values (target_product, p_event_id, 'stock_count_adjustment', 0, 'note', 'Count matches', false);
    insert into public.count_submissions (product_id, counted, inventory_revision, status)
    values (target_product, counted, revision, 'approved');
    return;
  end if;
  if p_actor.role <> 'admin' then
    insert into public.count_submissions (product_id, counted, inventory_revision, status)
    values (target_product, counted, revision, 'pending');
    return;
  end if;
  if target_batch is null then
    raise exception 'batch_required' using errcode = 'P0001';
  end if;
  delta := counted - balance.quantity;
  if not exists (
    select 1 from public.stock_batches batches
    where batches.id = target_batch
      and batches.product_id = target_product
      and batches.quantity + delta >= 0
    for update
  ) then
    raise exception 'batch_cannot_absorb' using errcode = 'P0001';
  end if;
  update public.stock_batches batches
  set quantity = batches.quantity + delta
  where batches.id = target_batch and batches.product_id = target_product;
  update public.stock_balances balances
  set quantity = counted, inventory_revision = balances.inventory_revision + 1
  where balances.product_id = target_product;
  insert into public.stock_movements (product_id, event_id, movement_type, quantity, direction, note, batch_id, affects_balance)
  values (target_product, p_event_id, 'stock_count_adjustment', abs(delta), case when delta > 0 then 'in' else 'out' end, 'Count adjustment', target_batch, true);
  insert into public.count_submissions (product_id, counted, inventory_revision, status, batch_id)
  values (target_product, counted, revision, 'approved', target_batch);
end;
$$;

create function app_private.apply_reversal(p_event_id uuid, p_payload jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  original public.stock_movements;
begin
  select * into original from public.stock_movements where event_id = (p_payload->>'original_event_id')::uuid limit 1;
  if original.id is null then
    raise exception 'missing_movement' using errcode = 'P0001';
  end if;
  if not original.affects_balance then
    insert into public.stock_movements (product_id, event_id, movement_type, quantity, direction, note, affects_balance)
    values (original.product_id, p_event_id, 'stock_reversal', original.quantity, 'note', 'Reversal of history', false);
    return;
  end if;
  if original.direction = 'in' then
    perform app_private.apply_outbound(p_event_id, original.product_id, original.quantity, 'Reversal', 'stock_reversal', original.batch_id);
  elsif original.direction = 'out' then
    perform app_private.apply_inbound(p_event_id, original.product_id, original.quantity, 'Reversal', null, 'stock_reversal');
  else
    raise exception 'reversal_unsupported' using errcode = 'P0001';
  end if;
end;
$$;

create function app_private.apply_attendance(p_event_id uuid, p_type text, p_payload jsonb, p_actor public.profiles, p_device uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  employee_id uuid;
  occurred timestamptz := (p_payload->>'occurred_at')::timestamptz;
  shift public.attendance_shifts;
begin
  select id into employee_id from public.employees where profile_id = p_actor.id;
  if employee_id is null or employee_id is distinct from (p_payload->>'employee_id')::uuid then
    raise exception 'actor_mismatch' using errcode = 'P0001';
  end if;
  if occurred is null then
    raise exception 'bad_time' using errcode = 'P0001';
  end if;
  select * into shift from public.attendance_shifts
  where employee_id = employee_id and clock_out_at is null
  for update;
  if p_type = 'attendance_clock_in' then
    if shift.id is not null then
      raise exception 'shift_open' using errcode = 'P0001';
    end if;
    insert into public.attendance_shifts (employee_id, clock_in_at) values (employee_id, occurred) returning * into shift;
  elsif p_type = 'attendance_clock_out' then
    if shift.id is null then
      raise exception 'shift_closed' using errcode = 'P0001';
    end if;
    if occurred < shift.clock_in_at then
      raise exception 'bad_time' using errcode = 'P0001';
    end if;
    if exists (select 1 from public.attendance_breaks where shift_id = shift.id and ended_at is null) then
      raise exception 'break_open' using errcode = 'P0001';
    end if;
    update public.attendance_shifts set clock_out_at = occurred where id = shift.id;
  elsif p_type = 'attendance_break_start' then
    if shift.id is null then
      raise exception 'shift_closed' using errcode = 'P0001';
    end if;
    if exists (select 1 from public.attendance_breaks where shift_id = shift.id and ended_at is null) then
      raise exception 'break_open' using errcode = 'P0001';
    end if;
    insert into public.attendance_breaks (shift_id, started_at) values (shift.id, occurred);
  elsif p_type = 'attendance_break_end' then
    if shift.id is null then
      raise exception 'shift_closed' using errcode = 'P0001';
    end if;
    update public.attendance_breaks
    set ended_at = occurred
    where id = (
      select id from public.attendance_breaks
      where shift_id = shift.id and ended_at is null and occurred >= started_at
      limit 1
    );
    if not found then
      raise exception 'break_closed' using errcode = 'P0001';
    end if;
  else
    raise exception 'forbidden_event' using errcode = 'P0001';
  end if;
  insert into public.attendance_events (id, employee_id, shift_id, event_type, occurred_at, device_id)
  values (p_event_id, employee_id, shift.id, p_type, occurred, p_device);
end;
$$;

create function app_private.apply_event(p_event jsonb, p_device uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor public.profiles;
  event_type text := p_event->>'type';
  event_id uuid := (p_event->>'event_id')::uuid;
  payload jsonb := coalesce(p_event->'payload', '{}'::jsonb);
  compat public.app_compatibility;
  line jsonb;
  product_row public.products;
begin
  select * into compat from public.app_compatibility where id = 1;
  if (p_event->>'schema_version')::integer is distinct from compat.schema_version
     or (p_event->>'payload_version')::integer < compat.min_payload_version
     or (p_event->>'payload_version')::integer > compat.max_payload_version then
    raise exception 'unsupported_payload' using errcode = 'P0001';
  end if;
  if p_event ? 'device_id' and (p_event->>'device_id')::uuid is distinct from p_device then
    raise exception 'device_mismatch' using errcode = 'P0001';
  end if;
  actor := app_private.require_actor((p_event->>'actor_profile_id')::uuid, event_type);
  if event_type in ('stock_receipt', 'stock_production') then
    if jsonb_typeof(payload->'lines') = 'array' then
      for line in select value from jsonb_array_elements(payload->'lines') loop
        perform app_private.apply_inbound(
          event_id, (line->>'product_id')::uuid, (line->>'quantity')::bigint,
          line->>'note', nullif(line->>'expires_on', '')::date, event_type
        );
      end loop;
    else
      perform app_private.apply_inbound(
        event_id, (payload->>'product_id')::uuid, (payload->>'quantity')::bigint,
        payload->>'note', nullif(payload->>'expires_on', '')::date, event_type
      );
    end if;
  elsif event_type in ('stock_damage', 'stock_spoilage', 'stock_supplier_return', 'stock_manual_removal') then
    perform app_private.apply_outbound(
      event_id, (payload->>'product_id')::uuid, (payload->>'quantity')::bigint,
      payload->>'note', event_type, nullif(payload->>'batch_id', '')::uuid
    );
  elsif event_type = 'stock_opening' then
    perform app_private.apply_opening(event_id, payload);
  elsif event_type = 'stock_count_adjustment' then
    perform app_private.apply_count(event_id, payload, actor);
  elsif event_type = 'stock_reversal' then
    perform app_private.apply_reversal(event_id, payload);
  elsif event_type in ('attendance_clock_in', 'attendance_clock_out', 'attendance_break_start', 'attendance_break_end') then
    perform app_private.apply_attendance(event_id, event_type, payload, actor, p_device);
  elsif event_type = 'price_change' then
    perform set_config('app.price_event_id', event_id::text, true);
    perform app_private.write_price(
      (payload->>'product_id')::uuid,
      (payload->>'centavos')::bigint,
      coalesce((payload->>'confirm_zero')::boolean, false),
      (p_event->>'base_version')::bigint,
      actor.id
    );
  elsif event_type = 'cost_change' then
    if (payload->>'centavos')::bigint = 0 and coalesce((payload->>'confirm_zero')::boolean, false) is not true then
      raise exception 'confirm_zero' using errcode = 'P0001';
    end if;
    if (payload->>'centavos')::bigint is not null and ((payload->>'centavos')::bigint < 0 or (payload->>'centavos')::bigint >= 10000000000) then
      raise exception 'cost_out_of_range' using errcode = 'P0001';
    end if;
    insert into public.cost_history (product_id, old_centavos, new_centavos, actor_profile_id)
    select (payload->>'product_id')::uuid, cost_centavos, (payload->>'centavos')::bigint, actor.id
    from public.products
    left join public.product_costs on product_costs.product_id = products.id
    where products.id = (payload->>'product_id')::uuid;
    if not found then
      raise exception 'missing_product' using errcode = 'P0001';
    end if;
    insert into public.product_costs (product_id, cost_centavos)
    values ((payload->>'product_id')::uuid, (payload->>'centavos')::bigint)
    on conflict (product_id) do update
    set cost_centavos = excluded.cost_centavos, updated_at = pg_catalog.now();
    perform app_private.enqueue_command(
      'cost_change',
      jsonb_build_object('product_id', payload->>'product_id', 'new_centavos', (payload->>'centavos')::bigint),
      null
    );
  elsif event_type = 'draft_upsert' then
    insert into public.products (
      status, source_label, name, selling_price_centavos, barcode, base_unit, review_note, location_id
    )
    select 'draft', payload->>'source_label', payload->>'name', null, null,
      coalesce(payload->>'base_unit', 'piece'), payload->>'review_note', id
    from public.locations where is_default
    returning * into product_row;
    perform set_config('app.stock_write', 'on', true);
    insert into public.stock_balances (product_id, quantity, has_baseline) values (product_row.id, null, false);
  elsif event_type = 'product_upsert' then
    update public.products
    set name = btrim(payload->>'name'),
        category_id = app_private.category_for(payload->>'category'),
        review_note = nullif(btrim(coalesce(payload->>'review_note', '')), ''),
        record_version = record_version + 1,
        updated_at = pg_catalog.now()
    where id = (payload->>'product_id')::uuid
      and record_version = (p_event->>'base_version')::bigint
      and status <> 'archived';
    if not found then
      if exists (select 1 from public.products where id = (payload->>'product_id')::uuid and status = 'archived') then
        raise exception 'archived_product' using errcode = 'P0001';
      end if;
      raise exception 'version_conflict' using errcode = 'P0001';
    end if;
  elsif event_type = 'attendance_correction' then
    if payload->>'reason' is null or length(btrim(payload->>'reason')) = 0 then
      raise exception 'correction_reason' using errcode = 'P0001';
    end if;
    if nullif(payload->>'clock_out', '')::timestamptz is not null
       and nullif(payload->>'clock_out', '')::timestamptz < (payload->>'clock_in')::timestamptz then
      raise exception 'negative_duration' using errcode = 'P0001';
    end if;
    insert into public.attendance_audit (
      shift_id, original_clock_in, original_clock_out, corrected_clock_in, corrected_clock_out, reason, actor_profile_id
    )
    select id, clock_in_at, clock_out_at, (payload->>'clock_in')::timestamptz, nullif(payload->>'clock_out', '')::timestamptz, btrim(payload->>'reason'), actor.id
    from public.attendance_shifts
    where id = (payload->>'shift_id')::uuid
    for update;
    if not found then
      raise exception 'missing_shift' using errcode = 'P0001';
    end if;
    update public.attendance_shifts
    set clock_in_at = (payload->>'clock_in')::timestamptz,
        clock_out_at = nullif(payload->>'clock_out', '')::timestamptz
    where id = (payload->>'shift_id')::uuid;
  elsif event_type = 'closing_saved' then
    if coalesce(payload->>'day_status', 'open') not in ('open', 'closed') then
      raise exception 'bad_day_status' using errcode = 'P0001';
    end if;
    if app_private.closing_violation(coalesce(payload->'checklist', '{}'::jsonb), coalesce(payload->>'day_status', 'open') = 'closed') is not null then
      raise exception 'closing_incomplete' using errcode = 'P0001';
    end if;
    insert into public.closing_days (business_date, day_status, sync_status, checklist)
    values ((payload->>'business_date')::date, coalesce(payload->>'day_status', 'open'), 'unsynced', coalesce(payload->'checklist', '{}'::jsonb))
    on conflict (business_date) do update
    set day_status = excluded.day_status, checklist = excluded.checklist, updated_at = pg_catalog.now();
  elsif event_type = 'adjustment_decision' then
    update public.adjustment_requests
    set status = case when (payload->>'accepted')::boolean then 'accepted' else 'rejected' end
    where id = (payload->>'request_id')::uuid and status = 'waiting';
    if not found then
      raise exception 'missing_request' using errcode = 'P0001';
    end if;
  elsif event_type = 'pos_task_done' then
    update public.pos_update_tasks set status = 'done', done_at = pg_catalog.now()
    where id = (payload->>'task_id')::uuid;
  elsif event_type = 'import_job_staged' then
    insert into public.import_jobs (id, source_name, file_hash)
    values ((payload->>'job_id')::uuid, payload->>'source_name', payload->>'file_hash');
  elsif event_type = 'import_row_staged' then
    insert into public.import_rows (id, job_id, row_number, raw)
    values (
      (payload->>'row_id')::uuid,
      (payload->>'job_id')::uuid,
      (payload->>'row_number')::integer,
      coalesce(payload->'raw', '{}'::jsonb)
    );
  else
    raise exception 'unsupported_event' using errcode = 'P0001';
  end if;
end;
$$;

create function public.sync_push(p_events jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  device public.kiosk_devices;
  ev jsonb;
  incoming_id uuid;
  incoming_generation integer;
  seq bigint;
  hash text;
  prior public.applied_events;
  by_id public.applied_events;
  rejection public.sync_rejections;
  results jsonb := '[]'::jsonb;
  stop boolean := false;
begin
  if jsonb_typeof(p_events) <> 'array' then
    raise exception 'invalid_batch' using errcode = 'P0001';
  end if;
  device := app_private.require_device();
  for ev in select value from jsonb_array_elements(p_events) loop
    if stop then
      results := results || jsonb_build_array(jsonb_build_object('event_id', ev->>'event_id', 'status', 'not_attempted'));
      continue;
    end if;
    begin
      incoming_id := (ev->>'event_id')::uuid;
      incoming_generation := (ev->>'generation')::integer;
      seq := (ev->>'device_seq')::bigint;
      if incoming_id is null or incoming_generation is null or seq is null or seq < 1 then
        raise exception 'invalid_event' using errcode = 'P0001';
      end if;
    exception
      when sqlstate 'P0001' or sqlstate '22P02' then
        results := results || jsonb_build_array(jsonb_build_object('event_id', ev->>'event_id', 'status', 'rejected', 'reason', 'invalid_event'));
        stop := true;
        continue;
    end;
    if incoming_generation is distinct from device.generation then
      raise exception 'stale_generation' using errcode = 'P0001';
    end if;
    if seq > device.last_applied_seq + 1 then
      raise exception 'missing_sequence' using errcode = 'P0001';
    end if;
    hash := app_private.payload_hash(ev);
    select * into prior from public.applied_events applied
    where applied.device_id = device.id and applied.generation = incoming_generation and applied.device_seq = seq;
    if prior.event_id is not null then
      if prior.event_id = incoming_id and prior.payload_hash = hash and prior.device_id = device.id and prior.generation = incoming_generation and prior.device_seq = seq then
        results := results || jsonb_build_array(jsonb_build_object('event_id', incoming_id, 'status', 'duplicate'));
        continue;
      end if;
      raise exception 'sequence_conflict' using errcode = 'P0001';
    end if;
    select * into by_id from public.applied_events applied where applied.event_id = incoming_id;
    if by_id.event_id is not null then
      if by_id.device_id = device.id and by_id.generation = incoming_generation and by_id.device_seq = seq and by_id.payload_hash = hash then
        results := results || jsonb_build_array(jsonb_build_object('event_id', incoming_id, 'status', 'duplicate'));
        continue;
      end if;
      raise exception 'payload_conflict' using errcode = 'P0001';
    end if;
    if exists (
      select 1 from public.sequence_voids voids
      where voids.device_id = device.id and voids.generation = incoming_generation and voids.device_seq = seq
    ) then
      results := results || jsonb_build_array(jsonb_build_object('event_id', incoming_id, 'status', 'voided'));
      continue;
    end if;
    if seq <= device.last_applied_seq then
      raise exception 'sequence_conflict' using errcode = 'P0001';
    end if;
    select * into rejection from public.sync_rejections rejected
    where rejected.device_id = device.id and rejected.generation = incoming_generation and rejected.device_seq = seq;
    if rejection.event_id is not null and rejection.event_id is distinct from incoming_id then
      raise exception 'sequence_conflict' using errcode = 'P0001';
    end if;
    begin
      perform app_private.apply_event(ev, device.id);
      delete from public.sync_rejections rejected
      where rejected.device_id = device.id and rejected.generation = incoming_generation and rejected.device_seq = seq;
      insert into public.applied_events (event_id, device_id, generation, device_seq, event_type, payload_hash)
      values (incoming_id, device.id, incoming_generation, seq, ev->>'type', hash);
      update public.kiosk_devices set last_applied_seq = seq where id = device.id;
      device.last_applied_seq := seq;
      results := results || jsonb_build_array(jsonb_build_object('event_id', incoming_id, 'status', 'applied'));
    exception
      when sqlstate 'P0001' then
        if sqlerrm in ('stale_generation', 'missing_sequence', 'sequence_conflict', 'payload_conflict') then
          raise;
        end if;
        insert into public.sync_rejections (device_id, generation, device_seq, event_id, payload_hash, reason)
        values (device.id, incoming_generation, seq, incoming_id, hash, sqlerrm)
        on conflict (device_id, generation, device_seq) do update
        set event_id = excluded.event_id, payload_hash = excluded.payload_hash, reason = excluded.reason, created_at = pg_catalog.now();
        results := results || jsonb_build_array(jsonb_build_object(
          'event_id', incoming_id,
          'status', case when sqlerrm = 'version_conflict' then 'conflict' else 'rejected' end,
          'reason', sqlerrm
        ));
        stop := true;
      when sqlstate '22P02' or sqlstate '22003' or sqlstate '22007' or sqlstate '23502' or sqlstate '23514' then
        insert into public.sync_rejections (device_id, generation, device_seq, event_id, payload_hash, reason)
        values (device.id, incoming_generation, seq, incoming_id, hash, 'invalid_payload')
        on conflict (device_id, generation, device_seq) do update
        set event_id = excluded.event_id, payload_hash = excluded.payload_hash, reason = excluded.reason, created_at = pg_catalog.now();
        results := results || jsonb_build_array(jsonb_build_object('event_id', incoming_id, 'status', 'rejected', 'reason', 'invalid_payload'));
        stop := true;
    end;
  end loop;
  return jsonb_build_object('ok', true, 'results', results);
end;
$$;

create function public.sync_fence()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  device public.kiosk_devices;
  ids jsonb;
begin
  device := app_private.require_device();
  select coalesce(jsonb_agg(event_id), '[]'::jsonb) into ids
  from public.applied_events
  where device_id = device.id and generation = device.generation;
  return jsonb_build_object(
    'generation', device.generation,
    'last_applied_seq', device.last_applied_seq,
    'applied_event_ids', ids
  );
end;
$$;

create function public.sync_pull(p_cursor bigint)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  device public.kiosk_devices;
  commands jsonb;
  compat public.app_compatibility;
begin
  device := app_private.require_device();
  select * into compat from public.app_compatibility where id = 1;
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', id, 'cursor', cursor, 'command_type', command_type, 'payload', payload
  ) order by cursor), '[]'::jsonb)
  into commands
  from public.sync_commands
  where cursor > coalesce(p_cursor, 0);
  return jsonb_build_object(
    'generation', device.generation,
    'commands', commands,
    'schema_version', compat.schema_version,
    'min_payload_version', compat.min_payload_version,
    'max_payload_version', compat.max_payload_version,
    'min_kiosk_version', compat.min_kiosk_version,
    'max_kiosk_version', compat.max_kiosk_version
  );
end;
$$;

create function public.sync_ack(p_command_ids uuid[])
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  device public.kiosk_devices;
  inserted integer;
begin
  device := app_private.require_device();
  insert into public.sync_command_receipts (device_id, command_id)
  select device.id, command_id
  from unnest(coalesce(p_command_ids, array[]::uuid[])) as command_id
  join public.sync_commands commands on commands.id = command_id
  on conflict do nothing;
  get diagnostics inserted = row_count;
  return jsonb_build_object('ok', true, 'acked', inserted);
end;
$$;

revoke all on function public.sync_push(jsonb) from public, anon;
revoke all on function public.sync_fence() from public, anon;
revoke all on function public.sync_pull(bigint) from public, anon;
revoke all on function public.sync_ack(uuid[]) from public, anon;
grant execute on function public.sync_push(jsonb) to authenticated;
grant execute on function public.sync_fence() to authenticated;
grant execute on function public.sync_pull(bigint) to authenticated;
grant execute on function public.sync_ack(uuid[]) to authenticated;

revoke all on function app_private.require_device() from public, anon, authenticated;
revoke all on function app_private.payload_hash(jsonb) from public, anon, authenticated;
revoke all on function app_private.require_actor(uuid, text) from public, anon, authenticated;
revoke all on function app_private.lock_balance(uuid) from public, anon, authenticated;
revoke all on function app_private.ensure_tracked(uuid) from public, anon, authenticated;
revoke all on function app_private.apply_inbound(uuid, uuid, bigint, text, date, text) from public, anon, authenticated;
revoke all on function app_private.pick_batch(uuid, bigint, uuid, boolean) from public, anon, authenticated;
revoke all on function app_private.apply_outbound(uuid, uuid, bigint, text, text, uuid) from public, anon, authenticated;
revoke all on function app_private.apply_opening(uuid, jsonb) from public, anon, authenticated;
revoke all on function app_private.apply_count(uuid, jsonb, public.profiles) from public, anon, authenticated;
revoke all on function app_private.apply_reversal(uuid, jsonb) from public, anon, authenticated;
revoke all on function app_private.apply_attendance(uuid, text, jsonb, public.profiles, uuid) from public, anon, authenticated;
revoke all on function app_private.apply_event(jsonb, uuid) from public, anon, authenticated;
