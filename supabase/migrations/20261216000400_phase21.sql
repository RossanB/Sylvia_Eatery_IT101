-- Phase 2.1 corrective migration. The accepted Phase 2 files stay as history.
-- Attendance variables are qualified, a reversal names the movement it undoes,
-- and cloud commands carry the fields a future kiosk can apply.

alter table public.attendance_shifts
  add column record_version bigint not null default 1 check (record_version >= 1);

alter table public.attendance_audit
  add column break_resolutions jsonb not null default '[]'::jsonb;

alter table public.count_submissions
  add column origin_event_id uuid,
  add column submitter_profile_id uuid references public.profiles (id),
  add column reviewer_profile_id uuid references public.profiles (id),
  add column decided_at timestamptz,
  add column decision_reason text;

alter table public.sequence_voids
  add column payload_hash text not null;

alter table public.sync_commands
  add column payload_version integer not null default 1 check (payload_version >= 1);

create table public.stock_reversals (
  original_movement_id uuid primary key references public.stock_movements (id) on delete restrict,
  reversal_event_id uuid not null,
  reversal_movement_id uuid not null unique references public.stock_movements (id) on delete restrict,
  created_at timestamptz not null default pg_catalog.now()
);

create index stock_reversals_event_idx on public.stock_reversals (reversal_event_id);

create trigger stock_reversals_append_only
  before update or delete on public.stock_reversals
  for each row execute function app_private.refuse_mutation();

alter table public.stock_reversals enable row level security;
alter table public.stock_reversals force row level security;
revoke all on table public.stock_reversals from public, anon, authenticated;
grant all on table public.stock_reversals to service_role;
grant select on table public.stock_reversals to authenticated;

create policy reversals_read on public.stock_reversals for select to authenticated
  using (app_private.is_active_admin());

drop function app_private.enqueue_command(text, jsonb, bigint);

create function app_private.enqueue_command(
  p_type text,
  p_payload jsonb,
  p_base_version bigint,
  p_payload_version integer default 1
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  allocated bigint;
  command_id uuid := gen_random_uuid();
begin
  update public.sync_command_counter
  set next_cursor = next_cursor + 1
  where id = 1
  returning next_cursor - 1 into allocated;
  if allocated is null then
    raise exception 'command_counter_missing' using errcode = '55000';
  end if;
  insert into public.sync_commands (id, cursor, command_type, payload, base_version, payload_version)
  values (command_id, allocated, p_type, p_payload, p_base_version, coalesce(p_payload_version, 1));
  return command_id;
end;
$$;

create function app_private.current_operation()
returns text
language plpgsql
security definer
set search_path = ''
as $$
begin
  if nullif(pg_catalog.current_setting('app.operation_id', true), '') is null then
    perform set_config('app.operation_id', gen_random_uuid()::text, true);
  end if;
  return pg_catalog.current_setting('app.operation_id', true);
end;
$$;

create function app_private.begin_operation()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform set_config('app.operation_id', '', true);
end;
$$;

create function app_private.finite_timestamp(p_value timestamptz)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_value is not null
    and p_value <> 'infinity'::timestamptz
    and p_value <> '-infinity'::timestamptz;
$$;

create function app_private.enqueue_product_snapshot(p_product uuid, p_base_version bigint)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  product_row public.products;
  category_name text;
begin
  select * into product_row from public.products where id = p_product;
  if product_row.id is null then
    raise exception 'missing_product' using errcode = 'P0001';
  end if;
  select categories.name into category_name
  from public.categories categories
  where categories.id = product_row.category_id;
  perform app_private.enqueue_command(
    'product_upsert',
    jsonb_build_object(
      'representation', 'complete_record',
      'payload_version', 1,
      'operation_id', app_private.current_operation(),
      'product_id', product_row.id,
      'sku', product_row.sku,
      'name', product_row.name,
      'status', product_row.status,
      'category_id', product_row.category_id,
      'category', category_name,
      'base_unit', product_row.base_unit,
      'review_note', product_row.review_note,
      'source_label', product_row.source_label,
      'track_stock', product_row.track_stock,
      'location_id', product_row.location_id,
      'barcode', product_row.barcode,
      'supplier_id', product_row.supplier_id,
      'record_version', product_row.record_version,
      'base_version', p_base_version
    ),
    p_base_version,
    1
  );
end;
$$;

create function app_private.enqueue_employee_snapshot(p_profile uuid, p_base_version bigint)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  person public.profiles;
  employee_row uuid;
begin
  select * into person from public.profiles where id = p_profile;
  if person.id is null then
    raise exception 'missing_profile' using errcode = 'P0001';
  end if;
  select employees.id into employee_row
  from public.employees employees
  where employees.profile_id = person.id;
  perform app_private.enqueue_command(
    'employee_upsert',
    jsonb_build_object(
      'representation', 'complete_record',
      'payload_version', 1,
      'operation_id', app_private.current_operation(),
      'profile_id', person.id,
      'employee_id', employee_row,
      'auth_user_id', person.auth_user_id,
      'display_name', person.display_name,
      'role', person.role,
      'disabled', person.disabled_at is not null,
      'credential_epoch', person.credential_epoch,
      'record_version', person.record_version,
      'base_version', p_base_version
    ),
    p_base_version,
    1
  );
end;
$$;

create or replace function app_private.write_price(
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
      'representation', 'versioned_patch',
      'payload_version', 1,
      'operation_id', app_private.current_operation(),
      'product_id', p_product,
      'event_id', event_id,
      'pos_task_id', event_id,
      'old_centavos', current_price,
      'new_centavos', p_centavos,
      'base_version', current_version,
      'record_version', current_version + 1
    ),
    current_version,
    1
  );
  return event_id;
end;
$$;

drop function app_private.pick_batch(uuid, bigint, uuid, boolean);

create function app_private.pick_batch(
  p_product uuid,
  p_quantity bigint,
  p_explicit uuid,
  p_allow_expired boolean,
  p_allow_blocked boolean default false
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  chosen public.stock_batches;
  today date := (timezone('Asia/Manila', pg_catalog.now()))::date;
begin
  if p_explicit is not null then
    select * into chosen
    from public.stock_batches batches
    where batches.id = p_explicit
      and batches.product_id = p_product
      and batches.quantity >= p_quantity
    for update;
    if chosen.id is null then
      raise exception 'batch_cannot_absorb' using errcode = 'P0001';
    end if;
    if chosen.blocked and not p_allow_blocked then
      raise exception 'blocked_batch' using errcode = 'P0001';
    end if;
    if chosen.expires_on is not null and chosen.expires_on < today and not p_allow_expired then
      raise exception 'expired_batch' using errcode = 'P0001';
    end if;
    return chosen.id;
  end if;
  select * into chosen
  from public.stock_batches batches
  where batches.product_id = p_product
    and batches.quantity >= p_quantity
    and not batches.blocked
    and (batches.expires_on is null or batches.expires_on >= today)
  order by batches.expires_on asc nulls last, batches.received_at asc, batches.id asc
  limit 1
  for update;
  if chosen.id is null then
    raise exception 'batch_cannot_absorb' using errcode = 'P0001';
  end if;
  return chosen.id;
end;
$$;

create or replace function app_private.apply_outbound(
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
  allow_special boolean := p_type = 'stock_spoilage';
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
  chosen := app_private.pick_batch(p_product, p_quantity, p_batch, allow_special, allow_special);
  update public.stock_batches set quantity = quantity - p_quantity where id = chosen;
  update public.stock_balances
  set quantity = quantity - p_quantity,
      inventory_revision = inventory_revision + 1
  where product_id = p_product;
  insert into public.stock_movements (product_id, event_id, movement_type, quantity, direction, note, batch_id, affects_balance)
  values (p_product, p_event_id, p_type, p_quantity, 'out', p_note, chosen, true);
end;
$$;

create or replace function app_private.apply_count(p_event_id uuid, p_payload jsonb, p_actor public.profiles)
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
    insert into public.count_submissions (
      product_id, counted, inventory_revision, status, origin_event_id, submitter_profile_id, decided_at
    ) values (
      target_product, counted, revision, 'approved', p_event_id, p_actor.id, pg_catalog.now()
    );
    return;
  end if;
  if p_actor.role <> 'admin' then
    insert into public.count_submissions (
      product_id, counted, inventory_revision, status, origin_event_id, submitter_profile_id
    ) values (
      target_product, counted, revision, 'pending', p_event_id, p_actor.id
    );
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
  insert into public.count_submissions (
    product_id, counted, inventory_revision, status, batch_id,
    origin_event_id, submitter_profile_id, reviewer_profile_id, decided_at
  ) values (
    target_product, counted, revision, 'approved', target_batch,
    p_event_id, p_actor.id, p_actor.id, pg_catalog.now()
  );
end;
$$;

create or replace function app_private.apply_reversal(p_event_id uuid, p_payload jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  original_event uuid := nullif(p_payload->>'original_event_id', '')::uuid;
  requested jsonb := p_payload->'movement_ids';
  complete boolean := coalesce((p_payload->>'complete')::boolean, false);
  target_ids uuid[];
  movement_count integer;
  movement public.stock_movements;
  reversing_id uuid;
begin
  if original_event is null then
    raise exception 'missing_movement' using errcode = 'P0001';
  end if;
  select count(*) into movement_count
  from public.stock_movements movements
  where movements.event_id = original_event;
  if movement_count = 0 then
    raise exception 'missing_movement' using errcode = 'P0001';
  end if;
  if requested is not null then
    if jsonb_typeof(requested) is distinct from 'array' or jsonb_array_length(requested) = 0 then
      raise exception 'ambiguous_reversal' using errcode = 'P0001';
    end if;
    if (
      select count(*) from jsonb_array_elements_text(requested)
    ) is distinct from (
      select count(distinct value) from jsonb_array_elements_text(requested)
    ) then
      raise exception 'ambiguous_reversal' using errcode = 'P0001';
    end if;
    select coalesce(array_agg(value::uuid), array[]::uuid[]) into target_ids
    from jsonb_array_elements_text(requested);
  elsif complete then
    select coalesce(array_agg(movements.id order by movements.id), array[]::uuid[]) into target_ids
    from public.stock_movements movements
    where movements.event_id = original_event;
  elsif movement_count = 1 then
    select array_agg(movements.id) into target_ids
    from public.stock_movements movements
    where movements.event_id = original_event;
  else
    raise exception 'ambiguous_reversal' using errcode = 'P0001';
  end if;
  if target_ids is null or cardinality(target_ids) = 0 then
    raise exception 'ambiguous_reversal' using errcode = 'P0001';
  end if;
  if exists (
    select 1
    from unnest(target_ids) as requested_id (movement_id)
    where not exists (
      select 1 from public.stock_movements movements
      where movements.id = requested_id.movement_id
        and movements.event_id = original_event
    )
  ) then
    raise exception 'missing_movement' using errcode = 'P0001';
  end if;

  for movement in
    select movements.*
    from public.stock_movements movements
    where movements.id = any (target_ids)
    order by movements.product_id, movements.id
    for update
  loop
    if exists (
      select 1 from public.stock_reversals reversals
      where reversals.original_movement_id = movement.id
    ) then
      raise exception 'already_reversed' using errcode = 'P0001';
    end if;
    if movement.movement_type = 'stock_opening' or movement.direction = 'set' then
      raise exception 'reversal_unsupported' using errcode = 'P0001';
    end if;
    if not movement.affects_balance or movement.direction = 'note' then
      insert into public.stock_movements (
        product_id, event_id, movement_type, quantity, direction, note, affects_balance
      ) values (
        movement.product_id, p_event_id, 'stock_reversal', movement.quantity, 'note',
        'Reversal of history', false
      ) returning id into reversing_id;
      insert into public.stock_reversals (original_movement_id, reversal_event_id, reversal_movement_id)
      values (movement.id, p_event_id, reversing_id);
      continue;
    end if;
    if movement.batch_id is null or movement.direction not in ('in', 'out') then
      raise exception 'reversal_unsupported' using errcode = 'P0001';
    end if;
    perform app_private.ensure_tracked(movement.product_id);
    perform app_private.lock_balance(movement.product_id);
    if movement.direction = 'in' then
      update public.stock_batches batches
      set quantity = batches.quantity - movement.quantity
      where batches.id = movement.batch_id
        and batches.product_id = movement.product_id
        and batches.quantity >= movement.quantity;
      if not found then
        raise exception 'batch_cannot_absorb' using errcode = 'P0001';
      end if;
      update public.stock_balances balances
      set quantity = balances.quantity - movement.quantity,
          inventory_revision = balances.inventory_revision + 1
      where balances.product_id = movement.product_id;
      insert into public.stock_movements (
        product_id, event_id, movement_type, quantity, direction, note, batch_id, affects_balance
      ) values (
        movement.product_id, p_event_id, 'stock_reversal', movement.quantity, 'out',
        'Reversal', movement.batch_id, true
      ) returning id into reversing_id;
    else
      update public.stock_batches batches
      set quantity = batches.quantity + movement.quantity
      where batches.id = movement.batch_id
        and batches.product_id = movement.product_id
        and batches.quantity + movement.quantity < 1000000000;
      if not found then
        raise exception 'batch_cannot_absorb' using errcode = 'P0001';
      end if;
      update public.stock_balances balances
      set quantity = balances.quantity + movement.quantity,
          inventory_revision = balances.inventory_revision + 1
      where balances.product_id = movement.product_id;
      insert into public.stock_movements (
        product_id, event_id, movement_type, quantity, direction, note, batch_id, affects_balance
      ) values (
        movement.product_id, p_event_id, 'stock_reversal', movement.quantity, 'in',
        'Reversal', movement.batch_id, true
      ) returning id into reversing_id;
    end if;
    insert into public.stock_reversals (original_movement_id, reversal_event_id, reversal_movement_id)
    values (movement.id, p_event_id, reversing_id);
  end loop;
end;
$$;

create or replace function app_private.apply_attendance(
  p_event_id uuid,
  p_type text,
  p_payload jsonb,
  p_actor public.profiles,
  p_device uuid
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor_employee uuid;
  event_time timestamptz := (p_payload->>'occurred_at')::timestamptz;
  open_shift public.attendance_shifts;
  open_break public.attendance_breaks;
begin
  select employees.id into actor_employee
  from public.employees employees
  where employees.profile_id = p_actor.id;
  if actor_employee is null or actor_employee is distinct from (p_payload->>'employee_id')::uuid then
    raise exception 'actor_mismatch' using errcode = 'P0001';
  end if;
  if not app_private.finite_timestamp(event_time) then
    raise exception 'bad_time' using errcode = 'P0001';
  end if;
  if exists (
    select 1
    from public.attendance_events events
    where events.employee_id = actor_employee
      and events.occurred_at > event_time
  ) then
    raise exception 'backward_time' using errcode = 'P0001';
  end if;
  select shifts.* into open_shift
  from public.attendance_shifts shifts
  where shifts.employee_id = actor_employee
    and shifts.clock_out_at is null
  for update;

  if p_type = 'attendance_clock_in' then
    if open_shift.id is not null then
      raise exception 'shift_open' using errcode = 'P0001';
    end if;
    insert into public.attendance_shifts (employee_id, clock_in_at)
    values (actor_employee, event_time)
    returning * into open_shift;
  elsif p_type = 'attendance_clock_out' then
    if open_shift.id is null then
      raise exception 'shift_closed' using errcode = 'P0001';
    end if;
    if event_time < open_shift.clock_in_at then
      raise exception 'bad_time' using errcode = 'P0001';
    end if;
    if exists (
      select 1 from public.attendance_breaks breaks
      where breaks.shift_id = open_shift.id
        and breaks.ended_at is not null
        and breaks.ended_at > event_time
    ) then
      raise exception 'bad_time' using errcode = 'P0001';
    end if;
    if exists (
      select 1 from public.attendance_breaks breaks
      where breaks.shift_id = open_shift.id
        and breaks.ended_at is null
    ) then
      raise exception 'break_open' using errcode = 'P0001';
    end if;
    update public.attendance_shifts shifts
    set clock_out_at = event_time
    where shifts.id = open_shift.id;
  elsif p_type = 'attendance_break_start' then
    if open_shift.id is null then
      raise exception 'shift_closed' using errcode = 'P0001';
    end if;
    if event_time < open_shift.clock_in_at then
      raise exception 'bad_time' using errcode = 'P0001';
    end if;
    if exists (
      select 1 from public.attendance_breaks breaks
      where breaks.shift_id = open_shift.id
        and breaks.ended_at is null
    ) then
      raise exception 'break_open' using errcode = 'P0001';
    end if;
    if exists (
      select 1 from public.attendance_breaks breaks
      where breaks.shift_id = open_shift.id
        and breaks.ended_at is not null
        and breaks.ended_at > event_time
    ) then
      raise exception 'bad_time' using errcode = 'P0001';
    end if;
    insert into public.attendance_breaks (shift_id, started_at)
    values (open_shift.id, event_time);
  elsif p_type = 'attendance_break_end' then
    if open_shift.id is null then
      raise exception 'shift_closed' using errcode = 'P0001';
    end if;
    select breaks.* into open_break
    from public.attendance_breaks breaks
    where breaks.shift_id = open_shift.id
      and breaks.ended_at is null
    for update;
    if open_break.id is null then
      raise exception 'break_closed' using errcode = 'P0001';
    end if;
    if event_time < open_break.started_at or event_time < open_shift.clock_in_at then
      raise exception 'bad_time' using errcode = 'P0001';
    end if;
    update public.attendance_breaks breaks
    set ended_at = event_time
    where breaks.id = open_break.id;
  else
    raise exception 'forbidden_event' using errcode = 'P0001';
  end if;

  insert into public.attendance_events (id, employee_id, shift_id, event_type, occurred_at, device_id)
  values (p_event_id, actor_employee, open_shift.id, p_type, event_time, p_device);
end;
$$;

create function app_private.correct_attendance(
  p_actor uuid,
  p_shift_id uuid,
  p_employee uuid,
  p_clock_in timestamptz,
  p_clock_out timestamptz,
  p_reason text,
  p_base_version bigint,
  p_break_end timestamptz,
  p_enqueue boolean
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  shift public.attendance_shifts;
  open_break public.attendance_breaks;
  resolutions jsonb := '[]'::jsonb;
begin
  if p_reason is null or length(btrim(p_reason)) = 0 then
    raise exception 'correction_reason' using errcode = 'P0001';
  end if;
  if not app_private.finite_timestamp(p_clock_in)
     or (p_clock_out is not null and not app_private.finite_timestamp(p_clock_out))
     or (p_break_end is not null and not app_private.finite_timestamp(p_break_end)) then
    raise exception 'bad_time' using errcode = 'P0001';
  end if;
  if p_clock_out is not null and p_clock_out < p_clock_in then
    raise exception 'negative_duration' using errcode = 'P0001';
  end if;
  if p_base_version is null then
    raise exception 'version_conflict' using errcode = 'P0001';
  end if;
  select shifts.* into shift
  from public.attendance_shifts shifts
  where shifts.id = p_shift_id
  for update;
  if shift.id is null then
    raise exception 'missing_shift' using errcode = 'P0001';
  end if;
  if p_employee is not null and p_employee is distinct from shift.employee_id then
    raise exception 'actor_mismatch' using errcode = 'P0001';
  end if;
  if p_base_version is distinct from shift.record_version then
    raise exception 'version_conflict' using errcode = 'P0001';
  end if;
  if exists (
    select 1
    from public.attendance_shifts other
    where other.employee_id = shift.employee_id
      and other.id <> shift.id
      and not (
        (other.clock_out_at is not null and other.clock_out_at <= p_clock_in)
        or (p_clock_out is not null and p_clock_out <= other.clock_in_at)
      )
  ) then
    raise exception 'overlap' using errcode = 'P0001';
  end if;
  select breaks.* into open_break
  from public.attendance_breaks breaks
  where breaks.shift_id = shift.id
    and breaks.ended_at is null
  for update;
  if p_clock_out is not null and open_break.id is not null and p_break_end is null then
    raise exception 'break_open' using errcode = 'P0001';
  end if;
  if p_break_end is not null then
    if open_break.id is null then
      raise exception 'break_closed' using errcode = 'P0001';
    end if;
    if p_break_end < open_break.started_at
       or p_break_end < p_clock_in
       or (p_clock_out is not null and p_break_end > p_clock_out) then
      raise exception 'bad_time' using errcode = 'P0001';
    end if;
    update public.attendance_breaks breaks
    set ended_at = p_break_end
    where breaks.id = open_break.id;
    resolutions := jsonb_build_array(jsonb_build_object(
      'break_id', open_break.id,
      'previous_ended_at', null,
      'ended_at', p_break_end
    ));
  end if;
  if exists (
    select 1
    from public.attendance_breaks breaks
    where breaks.shift_id = shift.id
      and (
        breaks.started_at < p_clock_in
        or (breaks.ended_at is not null and breaks.ended_at < breaks.started_at)
        or (breaks.ended_at is not null and breaks.ended_at < p_clock_in)
        or (p_clock_out is not null and breaks.ended_at is null)
        or (p_clock_out is not null and breaks.ended_at > p_clock_out)
      )
  ) then
    raise exception 'break_outside_shift' using errcode = 'P0001';
  end if;
  insert into public.attendance_audit (
    shift_id, original_clock_in, original_clock_out, corrected_clock_in, corrected_clock_out,
    reason, actor_profile_id, break_resolutions
  ) values (
    shift.id, shift.clock_in_at, shift.clock_out_at, p_clock_in, p_clock_out,
    btrim(p_reason), p_actor, resolutions
  );
  update public.attendance_shifts shifts
  set clock_in_at = p_clock_in,
      clock_out_at = p_clock_out,
      record_version = shifts.record_version + 1
  where shifts.id = shift.id;
  if p_enqueue then
    perform app_private.enqueue_command(
      'attendance_correction',
      jsonb_build_object(
        'representation', 'versioned_patch',
        'payload_version', 1,
        'operation_id', app_private.current_operation(),
        'shift_id', shift.id,
        'employee_id', shift.employee_id,
        'clock_in', p_clock_in,
        'clock_out', p_clock_out,
        'previous_clock_in', shift.clock_in_at,
        'previous_clock_out', shift.clock_out_at,
        'reason', btrim(p_reason),
        'base_version', p_base_version,
        'record_version', shift.record_version + 1,
        'break_end', p_break_end,
        'breaks', coalesce((
          select jsonb_agg(jsonb_build_object(
            'break_id', breaks.id,
            'started_at', breaks.started_at,
            'ended_at', breaks.ended_at
          ) order by breaks.started_at, breaks.id)
          from public.attendance_breaks breaks
          where breaks.shift_id = shift.id
        ), '[]'::jsonb)
      ),
      p_base_version,
      1
    );
  end if;
end;
$$;

drop function public.admin_correct_attendance(uuid, timestamptz, timestamptz, text);

create function public.admin_correct_attendance(
  p_shift_id uuid,
  p_clock_in timestamptz,
  p_clock_out timestamptz,
  p_reason text,
  p_base_version bigint,
  p_break_end timestamptz default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor public.profiles;
begin
  perform app_private.begin_operation();
  actor := app_private.require_active_admin();
  perform app_private.correct_attendance(
    actor.id, p_shift_id, null, p_clock_in, p_clock_out, p_reason, p_base_version, p_break_end, true
  );
  return jsonb_build_object('ok', true);
exception
  when sqlstate 'P0001' then
    return jsonb_build_object('ok', false, 'error', case sqlerrm
      when 'correction_reason' then 'Add the reason for this correction.'
      when 'negative_duration' then 'That interval is negative.'
      when 'overlap' then 'That correction overlaps another shift.'
      when 'break_open' then 'End the open break before closing this shift.'
      when 'bad_time' then 'That attendance time is not valid.'
      else sqlerrm
    end);
end;
$$;

create function public.admin_decide_count(
  p_submission_id uuid,
  p_approve boolean,
  p_batch_id uuid,
  p_reason text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor public.profiles;
  submission public.count_submissions;
  balance public.stock_balances;
  delta bigint;
  chosen uuid;
  today date := (timezone('Asia/Manila', pg_catalog.now()))::date;
begin
  perform app_private.begin_operation();
  actor := app_private.require_active_admin();
  select * into submission
  from public.count_submissions
  where id = p_submission_id
  for update;
  if submission.id is null then
    return jsonb_build_object('ok', false, 'error', 'missing_submission');
  end if;
  if submission.status <> 'pending' then
    return jsonb_build_object('ok', false, 'error', 'already_decided');
  end if;
  if coalesce(p_approve, false) is not true then
    if p_reason is null or length(btrim(p_reason)) = 0 then
      return jsonb_build_object('ok', false, 'error', 'Add the reason for this decision.');
    end if;
    update public.count_submissions
    set status = 'rejected',
        reviewer_profile_id = actor.id,
        decided_at = pg_catalog.now(),
        decision_reason = btrim(p_reason)
    where id = submission.id;
    perform app_private.enqueue_command(
      'count_decision',
      jsonb_build_object(
        'representation', 'versioned_patch',
        'payload_version', 1,
        'operation_id', app_private.current_operation(),
        'submission_id', submission.id,
        'origin_event_id', submission.origin_event_id,
        'product_id', submission.product_id,
        'counted', submission.counted,
        'inventory_revision', submission.inventory_revision,
        'decision', 'rejected',
        'batch_id', null,
        'quantity_delta', 0,
        'reason', btrim(p_reason),
        'reviewer_profile_id', actor.id
      ),
      submission.inventory_revision,
      1
    );
    return jsonb_build_object('ok', true);
  end if;

  perform app_private.ensure_tracked(submission.product_id);
  balance := app_private.lock_balance(submission.product_id);
  if submission.inventory_revision is distinct from balance.inventory_revision then
    return jsonb_build_object('ok', false, 'error', 'stale_revision');
  end if;
  delta := submission.counted - balance.quantity;
  if delta <> 0 then
    if delta < 0 then
      chosen := app_private.pick_batch(submission.product_id, abs(delta), p_batch_id, true, true);
    elsif p_batch_id is not null then
      select batches.id into chosen
      from public.stock_batches batches
      where batches.id = p_batch_id
        and batches.product_id = submission.product_id
      for update;
      if chosen is null then
        raise exception 'batch_cannot_absorb' using errcode = 'P0001';
      end if;
    else
      select batches.id into chosen
      from public.stock_batches batches
      where batches.product_id = submission.product_id
        and not batches.blocked
        and (batches.expires_on is null or batches.expires_on >= today)
      order by batches.expires_on asc nulls last, batches.received_at asc, batches.id asc
      limit 1
      for update;
      if chosen is null then
        raise exception 'batch_required' using errcode = 'P0001';
      end if;
    end if;
    update public.stock_batches batches
    set quantity = batches.quantity + delta
    where batches.id = chosen
      and batches.product_id = submission.product_id
      and batches.quantity + delta >= 0
      and batches.quantity + delta < 1000000000;
    if not found then
      raise exception 'batch_cannot_absorb' using errcode = 'P0001';
    end if;
    update public.stock_balances balances
    set quantity = submission.counted,
        inventory_revision = balances.inventory_revision + 1
    where balances.product_id = submission.product_id;
    insert into public.stock_movements (
      product_id, event_id, movement_type, quantity, direction, note, batch_id, affects_balance
    ) values (
      submission.product_id, submission.origin_event_id, 'stock_count_adjustment', abs(delta),
      case when delta > 0 then 'in' else 'out' end, 'Approved count', chosen, true
    );
  end if;
  update public.count_submissions
  set status = 'approved',
      batch_id = chosen,
      reviewer_profile_id = actor.id,
      decided_at = pg_catalog.now(),
      decision_reason = nullif(btrim(coalesce(p_reason, '')), '')
  where id = submission.id;
  perform app_private.enqueue_command(
    'count_decision',
    jsonb_build_object(
      'representation', 'versioned_patch',
      'payload_version', 1,
      'operation_id', app_private.current_operation(),
      'submission_id', submission.id,
      'origin_event_id', submission.origin_event_id,
      'product_id', submission.product_id,
      'counted', submission.counted,
      'inventory_revision', submission.inventory_revision,
      'decision', 'approved',
      'batch_id', chosen,
      'quantity_delta', delta,
      'reason', nullif(btrim(coalesce(p_reason, '')), ''),
      'reviewer_profile_id', actor.id
    ),
    submission.inventory_revision,
    1
  );
  return jsonb_build_object('ok', true);
exception
  when sqlstate 'P0001' then
    return jsonb_build_object('ok', false, 'error', sqlerrm);
end;
$$;

create or replace function public.admin_create_product(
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
  perform app_private.begin_operation();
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
  perform app_private.enqueue_product_snapshot(product_id, null);
  if p_price_centavos is not null then
    perform app_private.write_price(product_id, p_price_centavos, coalesce(p_confirm_zero, false), 1, actor.id);
  end if;
  return jsonb_build_object('ok', true, 'id', product_id, 'sku', sku);
exception
  when sqlstate 'P0001' then
    return jsonb_build_object('ok', false, 'error', sqlerrm);
end;
$$;

create or replace function public.admin_update_product(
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
  current_version bigint;
  product_status text;
begin
  perform app_private.begin_operation();
  perform app_private.require_active_admin();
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
  perform app_private.enqueue_product_snapshot(p_product_id, current_version);
  return jsonb_build_object('ok', true, 'id', p_product_id);
end;
$$;

create or replace function public.admin_approve_draft(p_product_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  current public.products;
  assigned_sku text;
begin
  perform app_private.begin_operation();
  perform app_private.require_active_admin();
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
  perform app_private.enqueue_product_snapshot(p_product_id, current.record_version);
  return jsonb_build_object('ok', true, 'id', p_product_id, 'sku', assigned_sku);
end;
$$;

create or replace function public.admin_save_product(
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
  perform app_private.begin_operation();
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
  perform app_private.enqueue_product_snapshot(p_product_id, current_version);
  if current_price is distinct from p_price_centavos then
    perform app_private.write_price(
      p_product_id, p_price_centavos, coalesce(p_confirm_zero, false), current_version + 1, actor.id
    );
  end if;
  return jsonb_build_object('ok', true, 'id', p_product_id);
exception
  when sqlstate 'P0001' then
    return jsonb_build_object('ok', false, 'error', sqlerrm);
end;
$$;

create or replace function public.admin_archive_product(p_product_id uuid)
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
  select record_version into current_version from public.products where id = p_product_id for update;
  if current_version is null then
    return jsonb_build_object('ok', false, 'error', 'missing_product');
  end if;
  update public.products
  set status = 'archived', record_version = record_version + 1, updated_at = pg_catalog.now()
  where id = p_product_id;
  perform app_private.enqueue_product_snapshot(p_product_id, current_version);
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.admin_set_tracking(p_product_id uuid, p_enabled boolean)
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
  select record_version into current_version from public.products where id = p_product_id for update;
  if current_version is null then
    return jsonb_build_object('ok', false, 'error', 'missing_product');
  end if;
  update public.products
  set track_stock = p_enabled, record_version = record_version + 1, updated_at = pg_catalog.now()
  where id = p_product_id;
  perform app_private.enqueue_product_snapshot(p_product_id, current_version);
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.admin_edit_employee(p_profile_id uuid, p_display_name text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  seen bigint;
begin
  perform app_private.begin_operation();
  perform app_private.require_active_admin();
  if p_display_name is null or length(btrim(p_display_name)) = 0 then
    return jsonb_build_object('ok', false, 'error', 'Enter a name.');
  end if;
  select record_version into seen from public.profiles where id = p_profile_id for update;
  if seen is null then
    return jsonb_build_object('ok', false, 'error', 'missing_profile');
  end if;
  update public.profiles
  set display_name = btrim(p_display_name), record_version = record_version + 1
  where id = p_profile_id;
  perform app_private.enqueue_employee_snapshot(p_profile_id, seen);
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.admin_set_employee_role(p_profile_id uuid, p_role text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_auth uuid;
  seen bigint;
begin
  perform app_private.begin_operation();
  perform app_private.require_active_admin();
  if p_role not in ('admin', 'staff') then
    return jsonb_build_object('ok', false, 'error', 'Choose a role.');
  end if;
  select auth_user_id, record_version into target_auth, seen
  from public.profiles where id = p_profile_id for update;
  if target_auth is null then
    return jsonb_build_object('ok', false, 'error', 'missing_profile');
  end if;
  if target_auth = auth.uid() then
    raise exception 'self_promotion' using errcode = '42501';
  end if;
  update public.profiles set role = p_role, record_version = record_version + 1 where id = p_profile_id;
  perform app_private.enqueue_employee_snapshot(p_profile_id, seen);
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.admin_disable_employee(p_profile_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  seen bigint;
  next_epoch integer;
  target_auth uuid;
begin
  perform app_private.begin_operation();
  perform app_private.require_active_admin();
  if exists (
    select 1
    from public.attendance_shifts shifts
    join public.employees employees on employees.id = shifts.employee_id
    where employees.profile_id = p_profile_id and shifts.clock_out_at is null
  ) then
    return jsonb_build_object('ok', false, 'error', 'Close the open shift before disabling this account.');
  end if;
  select record_version into seen from public.profiles where id = p_profile_id for update;
  update public.profiles
  set disabled_at = coalesce(disabled_at, pg_catalog.now()),
      credential_epoch = credential_epoch + 1,
      record_version = record_version + 1
  where id = p_profile_id
  returning credential_epoch, auth_user_id into next_epoch, target_auth;
  if next_epoch is null then
    return jsonb_build_object('ok', false, 'error', 'missing_profile');
  end if;
  perform app_private.enqueue_employee_snapshot(p_profile_id, seen);
  perform app_private.enqueue_command(
    'credential_epoch_changed',
    jsonb_build_object(
      'representation', 'versioned_patch',
      'payload_version', 1,
      'operation_id', app_private.current_operation(),
      'profile_id', p_profile_id,
      'auth_user_id', target_auth,
      'credential_epoch', next_epoch,
      'record_version', seen + 1,
      'disabled', true
    ),
    seen,
    1
  );
  return jsonb_build_object('ok', true, 'credential_epoch', next_epoch);
end;
$$;

create or replace function public.record_credential_rotation()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  next_epoch integer;
  profile_id uuid;
  seen bigint;
  user_id uuid := auth.uid();
begin
  perform app_private.begin_operation();
  select id, record_version into profile_id, seen
  from public.profiles
  where auth_user_id = user_id and disabled_at is null
  for update;
  if profile_id is null then
    raise exception 'active_account_required' using errcode = '42501';
  end if;
  update public.profiles
  set credential_epoch = credential_epoch + 1,
      record_version = record_version + 1
  where id = profile_id
  returning credential_epoch into next_epoch;
  perform app_private.enqueue_employee_snapshot(profile_id, seen);
  perform app_private.enqueue_command(
    'credential_epoch_changed',
    jsonb_build_object(
      'representation', 'versioned_patch',
      'payload_version', 1,
      'operation_id', app_private.current_operation(),
      'profile_id', profile_id,
      'auth_user_id', user_id,
      'credential_epoch', next_epoch,
      'record_version', seen + 1
    ),
    seen,
    1
  );
  return jsonb_build_object('ok', true, 'credential_epoch', next_epoch);
end;
$$;

create or replace function public.admin_file_adjustment(p_product_id uuid, p_delta bigint, p_note text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  request_id uuid;
begin
  perform app_private.begin_operation();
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
    jsonb_build_object(
      'representation', 'versioned_patch',
      'payload_version', 1,
      'operation_id', app_private.current_operation(),
      'request_id', request_id,
      'product_id', p_product_id,
      'quantity_delta', p_delta,
      'note', btrim(p_note)
    ),
    null,
    1
  );
  return jsonb_build_object('ok', true, 'id', request_id);
end;
$$;

create or replace function public.admin_restock_checkoff(p_product_id uuid, p_purchased boolean)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform app_private.begin_operation();
  perform app_private.require_active_admin();
  insert into public.restock_lines (product_id, purchased)
  values (p_product_id, p_purchased)
  on conflict (product_id) do update
  set purchased = excluded.purchased, updated_at = pg_catalog.now();
  perform app_private.enqueue_command(
    'restock_checkoff',
    jsonb_build_object(
      'representation', 'versioned_patch',
      'payload_version', 1,
      'operation_id', app_private.current_operation(),
      'product_id', p_product_id,
      'purchased', p_purchased
    ),
    null,
    1
  );
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function app_private.payload_hash(p_event jsonb)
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
    'created_at', p_event->>'created_at',
    'payload', p_event->'payload'
  ))::text, 'UTF8'), 'sha256'), 'hex');
$$;

create or replace function app_private.apply_event(p_event jsonb, p_device uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor public.profiles;
  event_type text := p_event->>'type';
  event_id uuid := (p_event->>'event_id')::uuid;
  payload jsonb := p_event->'payload';
  compat public.app_compatibility;
  line jsonb;
  product_row public.products;
  old_cost bigint;
begin
  perform app_private.begin_operation();
  if coalesce(event_type, '') = ''
     or nullif(p_event->>'actor_profile_id', '') is null
     or nullif(p_event->>'created_at', '') is null
     or nullif(p_event->>'payload_version', '') is null
     or nullif(p_event->>'schema_version', '') is null
     or payload is null
     or jsonb_typeof(payload) is distinct from 'object' then
    raise exception 'invalid_event' using errcode = 'P0001';
  end if;
  select * into compat from public.app_compatibility where id = 1;
  if (p_event->>'schema_version')::integer is distinct from compat.schema_version
     or (p_event->>'payload_version')::integer < compat.min_payload_version
     or (p_event->>'payload_version')::integer > compat.max_payload_version then
    raise exception 'unsupported_payload' using errcode = 'P0001';
  end if;
  if not app_private.finite_timestamp((p_event->>'created_at')::timestamptz) then
    raise exception 'invalid_event' using errcode = 'P0001';
  end if;
  if p_event ? 'device_id' and (p_event->>'device_id')::uuid is distinct from p_device then
    raise exception 'device_mismatch' using errcode = 'P0001';
  end if;
  actor := app_private.require_actor((p_event->>'actor_profile_id')::uuid, event_type);
  if event_type in ('stock_receipt', 'stock_production') then
    if payload ? 'lines' then
      if jsonb_typeof(payload->'lines') is distinct from 'array' then
        raise exception 'invalid_payload' using errcode = 'P0001';
      end if;
      if jsonb_array_length(payload->'lines') = 0 then
        raise exception 'empty_receipt' using errcode = 'P0001';
      end if;
      for line in select value from jsonb_array_elements(payload->'lines') loop
        if jsonb_typeof(line) is distinct from 'object' then
          raise exception 'invalid_payload' using errcode = 'P0001';
        end if;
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
    select costs.cost_centavos into old_cost
    from public.products products
    left join public.product_costs costs on costs.product_id = products.id
    where products.id = (payload->>'product_id')::uuid;
    if not found then
      raise exception 'missing_product' using errcode = 'P0001';
    end if;
    insert into public.cost_history (product_id, old_centavos, new_centavos, actor_profile_id)
    values ((payload->>'product_id')::uuid, old_cost, (payload->>'centavos')::bigint, actor.id);
    insert into public.product_costs (product_id, cost_centavos)
    values ((payload->>'product_id')::uuid, (payload->>'centavos')::bigint)
    on conflict (product_id) do update
    set cost_centavos = excluded.cost_centavos, updated_at = pg_catalog.now();
    perform app_private.enqueue_command(
      'cost_change',
      jsonb_build_object(
        'representation', 'versioned_patch',
        'payload_version', 1,
        'operation_id', app_private.current_operation(),
        'product_id', (payload->>'product_id')::uuid,
        'old_centavos', old_cost,
        'new_centavos', (payload->>'centavos')::bigint
      ),
      null,
      1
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
    if nullif(payload->>'shift_id', '') is null
       or nullif(payload->>'employee_id', '') is null
       or nullif(payload->>'clock_in', '') is null
       or nullif(payload->>'reason', '') is null then
      raise exception 'invalid_event' using errcode = 'P0001';
    end if;
    perform app_private.correct_attendance(
      actor.id,
      (payload->>'shift_id')::uuid,
      (payload->>'employee_id')::uuid,
      (payload->>'clock_in')::timestamptz,
      nullif(payload->>'clock_out', '')::timestamptz,
      payload->>'reason',
      nullif(p_event->>'base_version', '')::bigint,
      nullif(payload->>'break_end', '')::timestamptz,
      false
    );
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

create or replace function public.sync_push(p_events jsonb)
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
      if exists (
        select 1 from public.sequence_voids voids
        where voids.device_id = device.id
          and voids.generation = incoming_generation
          and voids.device_seq = seq
          and voids.rejected_event_id = incoming_id
          and voids.payload_hash = hash
      ) then
        results := results || jsonb_build_array(jsonb_build_object('event_id', incoming_id, 'status', 'voided'));
        continue;
      end if;
      raise exception 'sequence_conflict' using errcode = 'P0001';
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
    'generation', device.generation,
    'commands', command_rows,
    'schema_version', compat.schema_version,
    'min_payload_version', compat.min_payload_version,
    'max_payload_version', compat.max_payload_version,
    'min_kiosk_version', compat.min_kiosk_version,
    'max_kiosk_version', compat.max_kiosk_version
  );
end;
$$;

create or replace function public.admin_void_sequence(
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
  insert into public.sequence_voids (
    device_id, generation, device_seq, rejected_event_id, payload_hash, reason, actor_profile_id
  )
  select rejected.device_id, rejected.generation, rejected.device_seq, rejected.event_id, rejected.payload_hash, btrim(p_reason), actor.id
  from public.sync_rejections rejected
  where rejected.device_id = device.id and rejected.generation = p_generation and rejected.device_seq = p_seq;
  delete from public.sync_rejections rejected
  where rejected.device_id = device.id and rejected.generation = p_generation and rejected.device_seq = p_seq;
  update public.kiosk_devices set last_applied_seq = p_seq where id = device.id;
  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function app_private.enqueue_command(text, jsonb, bigint, integer) from public, anon, authenticated;
revoke all on function app_private.current_operation() from public, anon, authenticated;
revoke all on function app_private.begin_operation() from public, anon, authenticated;
revoke all on function app_private.finite_timestamp(timestamptz) from public, anon, authenticated;
revoke all on function app_private.enqueue_product_snapshot(uuid, bigint) from public, anon, authenticated;
revoke all on function app_private.enqueue_employee_snapshot(uuid, bigint) from public, anon, authenticated;
revoke all on function app_private.pick_batch(uuid, bigint, uuid, boolean, boolean) from public, anon, authenticated;
revoke all on function app_private.correct_attendance(uuid, uuid, uuid, timestamptz, timestamptz, text, bigint, timestamptz, boolean) from public, anon, authenticated;

revoke all on function public.admin_correct_attendance(uuid, timestamptz, timestamptz, text, bigint, timestamptz) from public, anon;
grant execute on function public.admin_correct_attendance(uuid, timestamptz, timestamptz, text, bigint, timestamptz) to authenticated;
revoke all on function public.admin_decide_count(uuid, boolean, uuid, text) from public, anon;
grant execute on function public.admin_decide_count(uuid, boolean, uuid, text) to authenticated;
