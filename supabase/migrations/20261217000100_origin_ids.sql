-- Phase 3 compatibility. Payload version 1 may omit origin ids. Version 2 requires them.
-- An invalid supplied id is rejected. A colliding id is rejected. Omitted version-1 ids are still generated.

update public.app_compatibility set max_payload_version = 2 where id = 1;

create table public.sku_leases (
  id uuid primary key default gen_random_uuid(),
  device_id uuid not null references public.kiosk_devices (id),
  generation integer not null check (generation >= 1),
  range_start integer not null check (range_start between 1 and 99999),
  range_end integer not null check (range_end between 1 and 99999),
  synthetic boolean not null default false,
  created_at timestamptz not null default pg_catalog.now(),
  check (range_end >= range_start)
);

create table public.sku_consumptions (
  sku text primary key,
  device_id uuid not null,
  generation integer not null,
  lease_id uuid not null references public.sku_leases (id),
  product_id uuid,
  created_at timestamptz not null default pg_catalog.now()
);

create function app_private.leases_overlap()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (
    select 1 from public.sku_leases other
    where other.id is distinct from new.id
      and new.range_start <= other.range_end
      and other.range_start <= new.range_end
  ) then
    raise exception 'lease_overlap' using errcode = 'P0001';
  end if;
  if exists (
    select 1 from public.sku_consumptions consumed
    where substring(consumed.sku from 5)::integer between new.range_start and new.range_end
  ) or exists (
    select 1 from public.products products
    where products.sku is not null
      and substring(products.sku from 5)::integer between new.range_start and new.range_end
  ) then
    raise exception 'lease_already_issued' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

create trigger sku_leases_no_overlap
before insert or update on public.sku_leases
for each row execute function app_private.leases_overlap();

create or replace function app_private.next_sku()
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  n bigint;
    candidate text;
begin
  loop
    n := pg_catalog.nextval('public.sku_seq');
    if n > 99999 then
      raise exception 'sku_exhausted' using errcode = 'P0001';
    end if;
    candidate := 'SYL-' || pg_catalog.lpad(n::text, 5, '0');
    if exists (
      select 1 from public.sku_leases leases
      where n between leases.range_start and leases.range_end
    ) then
      continue;
    end if;
    if exists (select 1 from public.sku_consumptions consumed where consumed.sku = candidate) then
      continue;
    end if;
    return candidate;
  end loop;
end;
$$;

create function app_private.origin_uuid(p_text text, p_required boolean)
returns uuid
language plpgsql
volatile
set search_path = ''
as $$
declare
  parsed uuid;
begin
  if p_text is null or btrim(p_text) = '' then
    if p_required then
      raise exception 'missing_origin_id' using errcode = 'P0001';
    end if;
    return gen_random_uuid();
  end if;
  begin
    parsed := btrim(p_text)::uuid;
  exception
    when invalid_text_representation then
      raise exception 'invalid_origin_id' using errcode = 'P0001';
  end;
  return parsed;
end;
$$;

create function app_private.require_origin()
returns boolean
language sql
stable
set search_path = ''
as $$
  select pg_catalog.current_setting('app.require_origin', true) = '1';
$$;

create function app_private.claim_origin(p_id uuid)
returns uuid
language plpgsql
volatile
set search_path = ''
as $$
begin
  if exists (select 1 from public.products where id = p_id)
     or exists (select 1 from public.stock_batches where id = p_id)
     or exists (select 1 from public.stock_movements where id = p_id)
     or exists (select 1 from public.count_submissions where id = p_id)
     or exists (select 1 from public.attendance_shifts where id = p_id)
     or exists (select 1 from public.attendance_breaks where id = p_id)
     or exists (select 1 from public.attendance_events where id = p_id)
     or exists (select 1 from public.attendance_audit where id = p_id) then
    raise exception 'origin_collision' using errcode = 'P0001';
  end if;
  return p_id;
end;
$$;

create function app_private.consume_leased_sku(
  p_device uuid,
  p_generation integer,
  p_sku text,
  p_product uuid
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  n integer;
  lease public.sku_leases;
begin
  if p_sku is null or p_sku !~ '^SYL-[0-9]{5}$' then
    raise exception 'invalid_sku' using errcode = 'P0001';
  end if;
  n := substring(p_sku from 5)::integer;
  select leases.* into lease
  from public.sku_leases leases
  where leases.device_id = p_device
    and leases.generation = p_generation
    and n between leases.range_start and leases.range_end
  for update;
  if lease.id is null then
    raise exception 'sku_lease_denied' using errcode = 'P0001';
  end if;
  insert into public.sku_consumptions (sku, device_id, generation, lease_id, product_id)
  values (p_sku, p_device, p_generation, lease.id, p_product);
exception
  when unique_violation then
    raise exception 'sku_consumed' using errcode = 'P0001';
end;
$$;

drop function app_private.apply_inbound(uuid, uuid, bigint, text, date, text);

create function app_private.apply_inbound(
  p_event_id uuid,
  p_product uuid,
  p_quantity bigint,
  p_note text,
  p_expires date,
  p_type text,
  p_batch text default null,
  p_movement text default null
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  balance public.stock_balances;
  batch_id uuid;
  movement_id uuid;
  required boolean := app_private.require_origin();
begin
  if p_quantity is null or p_quantity <= 0 or p_quantity >= 1000000000 then
    raise exception 'bad_quantity' using errcode = 'P0001';
  end if;
  perform app_private.ensure_tracked(p_product);
  balance := app_private.lock_balance(p_product);
  movement_id := app_private.claim_origin(app_private.origin_uuid(p_movement, required));
  if balance.has_baseline then
    batch_id := app_private.claim_origin(app_private.origin_uuid(p_batch, required));
    insert into public.stock_batches (id, product_id, quantity, expires_on)
    values (batch_id, p_product, p_quantity, p_expires);
    update public.stock_balances
    set quantity = quantity + p_quantity,
        inventory_revision = inventory_revision + 1
    where product_id = p_product;
    insert into public.stock_movements (id, product_id, event_id, movement_type, quantity, direction, note, batch_id, affects_balance)
    values (movement_id, p_product, p_event_id, p_type, p_quantity, 'in', p_note, batch_id, true);
  else
    insert into public.stock_movements (id, product_id, event_id, movement_type, quantity, direction, note, affects_balance)
    values (movement_id, p_product, p_event_id, p_type, p_quantity, 'in', p_note, false);
  end if;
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
  movement_id uuid;
  allow_special boolean := p_type = 'stock_spoilage';
  required boolean := app_private.require_origin();
begin
  if p_quantity is null or p_quantity <= 0 or p_quantity >= 1000000000 then
    raise exception 'bad_quantity' using errcode = 'P0001';
  end if;
  perform app_private.ensure_tracked(p_product);
  balance := app_private.lock_balance(p_product);
  movement_id := app_private.claim_origin(app_private.origin_uuid(nullif(pg_catalog.current_setting('app.movement_id', true), ''), required));
  if not balance.has_baseline then
    if p_type in ('stock_supplier_return', 'stock_manual_removal') then
      raise exception 'needs_baseline' using errcode = 'P0001';
    end if;
    insert into public.stock_movements (id, product_id, event_id, movement_type, quantity, direction, note, affects_balance)
    values (movement_id, p_product, p_event_id, p_type, p_quantity, 'out', p_note, false);
    return;
  end if;
  chosen := app_private.pick_batch(p_product, p_quantity, p_batch, allow_special, allow_special);
  update public.stock_batches set quantity = quantity - p_quantity where id = chosen;
  update public.stock_balances
  set quantity = quantity - p_quantity,
      inventory_revision = inventory_revision + 1
  where product_id = p_product;
  insert into public.stock_movements (id, product_id, event_id, movement_type, quantity, direction, note, batch_id, affects_balance)
  values (movement_id, p_product, p_event_id, p_type, p_quantity, 'out', p_note, chosen, true);
end;
$$;

create or replace function app_private.apply_opening(p_event_id uuid, p_payload jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_product uuid := (p_payload->>'product_id')::uuid;
  counted bigint := (p_payload->>'counted')::bigint;
  balance public.stock_balances;
  required boolean := app_private.require_origin();
  batch_id uuid;
  movement_id uuid;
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
  batch_id := app_private.claim_origin(app_private.origin_uuid(p_payload->>'batch_id', required));
  movement_id := app_private.claim_origin(app_private.origin_uuid(p_payload->>'movement_id', required));
  update public.stock_balances balances
  set quantity = counted, has_baseline = true, inventory_revision = balances.inventory_revision + 1
  where balances.product_id = target_product;
  insert into public.stock_batches (id, product_id, quantity) values (batch_id, target_product, counted);
  insert into public.stock_movements (id, product_id, event_id, movement_type, quantity, direction, note, batch_id, affects_balance)
  values (movement_id, target_product, p_event_id, 'stock_opening', counted, 'set', 'Opening count', batch_id, true);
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
  required boolean := app_private.require_origin();
  submission_id uuid;
  movement_id uuid;
  decision text := nullif(p_payload->>'decision', '');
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
  submission_id := app_private.origin_uuid(coalesce(p_payload->>'submission_id', p_payload->>'verification_id'), required);
  if exists (select 1 from public.count_submissions existing where existing.id = submission_id and existing.status <> 'pending') then
    raise exception 'already_resolved' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.count_submissions existing where existing.id = submission_id and existing.status = 'pending') then
    if decision is null then
      raise exception 'invalid_event' using errcode = 'P0001';
    end if;
    if decision = 'approved' and counted is distinct from balance.quantity then
      if target_batch is null then
        raise exception 'batch_required' using errcode = 'P0001';
      end if;
      delta := counted - balance.quantity;
      update public.stock_batches batches
      set quantity = batches.quantity + delta
      where batches.id = target_batch and batches.product_id = target_product and batches.quantity + delta >= 0;
      if not found then
        raise exception 'batch_cannot_absorb' using errcode = 'P0001';
      end if;
      movement_id := app_private.claim_origin(app_private.origin_uuid(p_payload->>'movement_id', required));
      update public.stock_balances balances
      set quantity = counted, inventory_revision = balances.inventory_revision + 1
      where balances.product_id = target_product;
      insert into public.stock_movements (id, product_id, event_id, movement_type, quantity, direction, note, batch_id, affects_balance)
      values (movement_id, target_product, p_event_id, 'stock_count_adjustment', abs(delta), case when delta > 0 then 'in' else 'out' end, 'Count adjustment', target_batch, true);
    end if;
    update public.count_submissions submissions
    set status = decision, reviewer_profile_id = p_actor.id, decided_at = pg_catalog.now()
    where submissions.id = submission_id;
    return;
  end if;
  perform app_private.claim_origin(submission_id);
  if counted = balance.quantity or decision = 'rejected' then
    movement_id := app_private.claim_origin(app_private.origin_uuid(p_payload->>'movement_id', false));
    insert into public.stock_movements (id, product_id, event_id, movement_type, quantity, direction, note, affects_balance)
    values (movement_id, target_product, p_event_id, 'stock_count_adjustment', 0, 'note', case when decision = 'rejected' then 'Count rejected' else 'Count matches' end, false);
    insert into public.count_submissions (
      id, product_id, counted, inventory_revision, status, origin_event_id, submitter_profile_id, reviewer_profile_id, decided_at, decision_reason
    ) values (
      submission_id, target_product, counted, revision,
      case when decision = 'rejected' then 'rejected' else 'approved' end,
      p_event_id, p_actor.id,
      case when decision = 'rejected' then p_actor.id else null end,
      pg_catalog.now(),
      nullif(p_payload->>'reason', '')
    );
    return;
  end if;
  if p_actor.role <> 'admin' and decision is null then
    insert into public.count_submissions (
      id, product_id, counted, inventory_revision, status, origin_event_id, submitter_profile_id
    ) values (
      submission_id, target_product, counted, revision, 'pending', p_event_id, p_actor.id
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
  movement_id := app_private.claim_origin(app_private.origin_uuid(p_payload->>'movement_id', required));
  update public.stock_batches batches
  set quantity = batches.quantity + delta
  where batches.id = target_batch and batches.product_id = target_product;
  update public.stock_balances balances
  set quantity = counted, inventory_revision = balances.inventory_revision + 1
  where balances.product_id = target_product;
  insert into public.stock_movements (id, product_id, event_id, movement_type, quantity, direction, note, batch_id, affects_balance)
  values (movement_id, target_product, p_event_id, 'stock_count_adjustment', abs(delta), case when delta > 0 then 'in' else 'out' end, 'Count adjustment', target_batch, true);
  insert into public.count_submissions (
    id, product_id, counted, inventory_revision, status, batch_id,
    origin_event_id, submitter_profile_id, reviewer_profile_id, decided_at
  ) values (
    submission_id, target_product, counted, revision, 'approved', target_batch,
    p_event_id, p_actor.id, p_actor.id, pg_catalog.now()
  );
end;
$$;

create function app_private.stamp_shift_id()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  supplied text := nullif(pg_catalog.current_setting('app.shift_id', true), '');
begin
  if supplied is not null or app_private.require_origin() then
    new.id := app_private.claim_origin(app_private.origin_uuid(supplied, app_private.require_origin()));
  end if;
  return new;
end;
$$;

create trigger attendance_shifts_origin
before insert on public.attendance_shifts
for each row execute function app_private.stamp_shift_id();

create function app_private.stamp_break_id()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  supplied text := nullif(pg_catalog.current_setting('app.break_id', true), '');
begin
  if supplied is not null or app_private.require_origin() then
    new.id := app_private.claim_origin(app_private.origin_uuid(supplied, app_private.require_origin()));
  end if;
  return new;
end;
$$;

create trigger attendance_breaks_origin
before insert on public.attendance_breaks
for each row execute function app_private.stamp_break_id();

create function app_private.stamp_audit_id()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  supplied text := nullif(pg_catalog.current_setting('app.correction_id', true), '');
begin
  if supplied is not null or app_private.require_origin() then
    new.id := app_private.claim_origin(app_private.origin_uuid(supplied, app_private.require_origin()));
  end if;
  return new;
end;
$$;

create trigger attendance_audit_origin
before insert on public.attendance_audit
for each row execute function app_private.stamp_audit_id();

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

  perform set_config('app.shift_id', coalesce(p_payload->>'shift_id', ''), true);
  perform set_config('app.break_id', coalesce(p_payload->>'break_id', ''), true);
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

create or replace function app_private.apply_reversal(p_event_id uuid, p_payload jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  required boolean := app_private.require_origin();
  supplied jsonb := coalesce(p_payload->'lines', '[]'::jsonb);
  original_event uuid := nullif(p_payload->>'original_event_id', '')::uuid;
  requested jsonb := p_payload->'movement_ids';
  complete boolean := coalesce((p_payload->>'complete')::boolean, false);
  target_ids uuid[];
  movement_count integer;
  movement public.stock_movements;
  reversing_id uuid;
begin
  if required and jsonb_typeof(supplied) is distinct from 'array' then
    raise exception 'missing_origin_id' using errcode = 'P0001';
  end if;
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
      reversing_id := app_private.claim_origin(app_private.origin_uuid((
        select line->>'reversal_movement_id'
        from jsonb_array_elements(supplied) line
        where line->>'original_movement_id' = movement.id::text
        limit 1
      ), required));
      insert into public.stock_movements (
        id, product_id, event_id, movement_type, quantity, direction, note, affects_balance
      ) values (
        reversing_id,
        movement.product_id, p_event_id, 'stock_reversal', movement.quantity, 'note',
        'Reversal of history', false
      );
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
      reversing_id := app_private.claim_origin(app_private.origin_uuid((
        select line->>'reversal_movement_id'
        from jsonb_array_elements(supplied) line
        where line->>'original_movement_id' = movement.id::text
        limit 1
      ), required));
      insert into public.stock_movements (
        id, product_id, event_id, movement_type, quantity, direction, note, batch_id, affects_balance
      ) values (
        reversing_id,
        movement.product_id, p_event_id, 'stock_reversal', movement.quantity, 'out',
        'Reversal', movement.batch_id, true
      );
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
      reversing_id := app_private.claim_origin(app_private.origin_uuid((
        select line->>'reversal_movement_id'
        from jsonb_array_elements(supplied) line
        where line->>'original_movement_id' = movement.id::text
        limit 1
      ), required));
      insert into public.stock_movements (
        id, product_id, event_id, movement_type, quantity, direction, note, batch_id, affects_balance
      ) values (
        reversing_id,
        movement.product_id, p_event_id, 'stock_reversal', movement.quantity, 'in',
        'Reversal', movement.batch_id, true
      );
    end if;
    insert into public.stock_reversals (original_movement_id, reversal_event_id, reversal_movement_id)
    values (movement.id, p_event_id, reversing_id);
  end loop;
end;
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
  perform set_config('app.require_origin', case when coalesce(p_event->>'payload_version', '1')::integer >= 2 then '1' else '0' end, true);
  perform set_config('app.shift_id', '', true);
  perform set_config('app.break_id', '', true);
  perform set_config('app.correction_id', '', true);
  perform set_config('app.movement_id', '', true);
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
          line->>'note', nullif(line->>'expires_on', '')::date, event_type,
          line->>'batch_id', line->>'line_id'
        );
      end loop;
    else
      perform app_private.apply_inbound(
        event_id, (payload->>'product_id')::uuid, (payload->>'quantity')::bigint,
        payload->>'note', nullif(payload->>'expires_on', '')::date, event_type,
        payload->>'batch_id', payload->>'line_id'
      );
    end if;
  elsif event_type in ('stock_damage', 'stock_spoilage', 'stock_supplier_return', 'stock_manual_removal') then
    perform set_config('app.movement_id', coalesce(payload->>'movement_id', ''), true);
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
      id, status, source_label, name, selling_price_centavos, barcode, base_unit, review_note, location_id
    )
    select app_private.claim_origin(app_private.origin_uuid(payload->>'product_id', app_private.require_origin())),
      'draft', payload->>'source_label', payload->>'name', null, null,
      coalesce(payload->>'base_unit', 'piece'), payload->>'review_note', id
    from public.locations where is_default
    returning * into product_row;
    perform set_config('app.stock_write', 'on', true);
    insert into public.stock_balances (product_id, quantity, has_baseline) values (product_row.id, null, false);
  elsif event_type = 'product_upsert' then
    if app_private.require_origin() and nullif(payload->>'product_id', '') is null then
      raise exception 'missing_origin_id' using errcode = 'P0001';
    end if;
    if not exists (select 1 from public.products where id = (payload->>'product_id')::uuid) then
      if app_private.require_origin() and nullif(p_event->>'base_version', '') is null then
        if nullif(payload->>'sku', '') is not null then
          perform app_private.consume_leased_sku(
            p_device, coalesce((p_event->>'generation')::integer, 1), payload->>'sku', (payload->>'product_id')::uuid
          );
        end if;
        insert into public.products (
          id, sku, status, source_label, name, base_unit, review_note, location_id, track_stock, record_version
        )
        select (payload->>'product_id')::uuid, nullif(payload->>'sku', ''), coalesce(payload->>'status', 'active'),
          coalesce(payload->>'source_label', payload->>'name'), btrim(payload->>'name'),
          coalesce(payload->>'base_unit', 'piece'), nullif(payload->>'review_note', ''), locations.id,
          coalesce((payload->>'track_stock')::boolean, true), coalesce((payload->>'record_version')::bigint, 1)
        from public.locations locations where locations.is_default;
        perform set_config('app.stock_write', 'on', true);
        insert into public.stock_balances (product_id, quantity, has_baseline)
        values ((payload->>'product_id')::uuid, null, false);
      elsif exists (select 1 from public.products where id = (payload->>'product_id')::uuid and status = 'archived') then
        raise exception 'archived_product' using errcode = 'P0001';
      else
        raise exception 'version_conflict' using errcode = 'P0001';
      end if;
    else
      if nullif(payload->>'sku', '') is not null and exists (
        select 1 from public.products products
        where products.id = (payload->>'product_id')::uuid and products.sku is null
      ) then
        perform app_private.consume_leased_sku(
          p_device, coalesce((p_event->>'generation')::integer, 1), payload->>'sku', (payload->>'product_id')::uuid
        );
      end if;
      update public.products
      set name = btrim(payload->>'name'),
          sku = coalesce(sku, nullif(payload->>'sku', '')),
          status = coalesce(nullif(payload->>'status', ''), status),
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
    end if;
  elsif event_type = 'attendance_correction' then
    perform set_config('app.correction_id', coalesce(payload->>'correction_id', ''), true);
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

revoke all on function app_private.origin_uuid(text, boolean) from public, anon, authenticated;
revoke all on function app_private.require_origin() from public, anon, authenticated;
revoke all on function app_private.claim_origin(uuid) from public, anon, authenticated;
revoke all on function app_private.consume_leased_sku(uuid, integer, text, uuid) from public, anon, authenticated;
revoke all on function app_private.apply_inbound(uuid, uuid, bigint, text, date, text, text, text) from public, anon, authenticated;
revoke all on function app_private.stamp_shift_id() from public, anon, authenticated;
revoke all on function app_private.stamp_break_id() from public, anon, authenticated;
revoke all on function app_private.stamp_audit_id() from public, anon, authenticated;
revoke all on function app_private.leases_overlap() from public, anon, authenticated;

alter table public.sku_leases enable row level security;
alter table public.sku_leases force row level security;
alter table public.sku_consumptions enable row level security;
alter table public.sku_consumptions force row level security;
revoke all on table public.sku_leases from public, anon, authenticated;
revoke all on table public.sku_consumptions from public, anon, authenticated;
grant all on table public.sku_leases to service_role;
grant all on table public.sku_consumptions to service_role;
