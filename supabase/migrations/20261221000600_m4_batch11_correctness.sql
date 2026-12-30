-- M4 Batch 1.1 correctness patch.
-- Additive replacements only. Historical migrations stay unchanged.
-- schema_version remains 1.

alter table public.stock_conflicts
  add column if not exists original_reason text,
  add column if not exists original_payload_hash text;

update public.stock_conflicts
set original_reason = coalesce(original_reason, reason),
    original_payload_hash = coalesce(original_payload_hash, payload_hash)
where original_reason is null
   or original_payload_hash is null;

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
    'adjustment_payload_invalid', 'adjustment_unapplied', 'adjustment_rejected'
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

create or replace function app_private.apply_inbound(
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
  existing public.stock_batches;
begin
  if p_quantity is null or p_quantity <= 0 or p_quantity >= 1000000000 then
    raise exception 'bad_quantity' using errcode = 'P0001';
  end if;
  perform app_private.ensure_tracked(p_product);
  balance := app_private.lock_balance(p_product);
  movement_id := app_private.claim_origin(app_private.origin_uuid(p_movement, required));
  if balance.has_baseline then
    if nullif(p_batch, '') is not null then
      select * into existing
      from public.stock_batches batches
      where batches.id = p_batch::uuid
      for update;
      if existing.id is not null then
        if existing.product_id is distinct from p_product then
          raise exception 'batch_cannot_absorb' using errcode = 'P0001';
        end if;
        update public.stock_batches
        set quantity = quantity + p_quantity
        where id = existing.id;
        update public.stock_balances
        set quantity = quantity + p_quantity
        where product_id = p_product;
        insert into public.stock_movements (id, product_id, event_id, movement_type, quantity, direction, note, batch_id, affects_balance)
        values (movement_id, p_product, p_event_id, p_type, p_quantity, 'in', p_note, existing.id, true);
        create temp table if not exists sylvia_revision_touch (product_id uuid primary key) on commit drop;
        insert into pg_temp.sylvia_revision_touch (product_id) values (p_product) on conflict do nothing;
        return;
      end if;
    end if;
    batch_id := app_private.claim_origin(app_private.origin_uuid(p_batch, required));
    insert into public.stock_batches (id, product_id, quantity, expires_on)
    values (batch_id, p_product, p_quantity, p_expires);
    update public.stock_balances
    set quantity = quantity + p_quantity
    where product_id = p_product;
    insert into public.stock_movements (id, product_id, event_id, movement_type, quantity, direction, note, batch_id, affects_balance)
    values (movement_id, p_product, p_event_id, p_type, p_quantity, 'in', p_note, batch_id, true);
    create temp table if not exists sylvia_revision_touch (product_id uuid primary key) on commit drop;
    insert into pg_temp.sylvia_revision_touch (product_id) values (p_product) on conflict do nothing;
  else
    insert into public.stock_movements (id, product_id, event_id, movement_type, quantity, direction, note, affects_balance)
    values (movement_id, p_product, p_event_id, p_type, p_quantity, 'in', p_note, false);
  end if;
end;
$$;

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

do $$
declare
  source text;
  begin_old text := $old$    perform app_private.begin_adjustment_apply(
      (payload->>'request_id')::uuid,
      event_id,
      (payload->>'product_id')::uuid
    );$old$;
  begin_new text := $new$    if payload ? 'lines' then
      raise exception 'adjustment_payload_invalid' using errcode = 'P0001';
    end if;
    perform app_private.begin_adjustment_apply(
      (payload->>'request_id')::uuid,
      event_id,
      (payload->>'product_id')::uuid,
      (payload->>'quantity')::bigint,
      event_type
    );$new$;
  decision_old text := $old$  elsif event_type = 'adjustment_decision' then
    update public.adjustment_requests
    set status = case when (payload->>'accepted')::boolean then 'accepted' else 'rejected' end
    where id = (payload->>'request_id')::uuid
      and status = 'waiting'
      and applied_event_id is null;
    if not found then
      if exists (
        select 1 from public.adjustment_requests
        where id = (payload->>'request_id')::uuid
          and applied_event_id is not null
          and status = 'accepted'
          and coalesce((payload->>'accepted')::boolean, false)
      ) then
        null;
      else
        raise exception 'missing_request' using errcode = 'P0001';
      end if;
    end if;$old$;
  decision_new text := $new$  elsif event_type = 'adjustment_decision' then
    if coalesce((payload->>'accepted')::boolean, false) then
      if exists (
        select 1 from public.adjustment_requests
        where id = (payload->>'request_id')::uuid
          and applied_event_id is not null
          and status = 'accepted'
      ) then
        null;
      elsif exists (
        select 1 from public.adjustment_requests
        where id = (payload->>'request_id')::uuid
          and applied_event_id is null
      ) then
        raise exception 'adjustment_unapplied' using errcode = 'P0001';
      else
        raise exception 'missing_request' using errcode = 'P0001';
      end if;
    else
      update public.adjustment_requests
      set status = 'rejected'
      where id = (payload->>'request_id')::uuid
        and status = 'waiting'
        and applied_event_id is null;
      if not found then
        if exists (
          select 1 from public.adjustment_requests
          where id = (payload->>'request_id')::uuid
            and status = 'rejected'
            and applied_event_id is null
        ) then
          null;
        else
          raise exception 'missing_request' using errcode = 'P0001';
        end if;
      end if;
    end if;$new$;
begin
  select pg_get_functiondef('app_private.apply_event(jsonb,uuid)'::regprocedure) into source;
  if position(begin_old in source) = 0 or position(decision_old in source) = 0 then
    raise exception 'm4 batch 1.1 apply_event source did not match';
  end if;
  source := replace(source, begin_old, begin_new);
  source := replace(source, decision_old, decision_new);
  execute source;
end;
$$;

drop function if exists app_private.begin_adjustment_apply(uuid, uuid, uuid);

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
  proof jsonb;
  prior public.applied_events;
  by_id public.applied_events;
  rejection public.sync_rejections;
  conflict_row public.stock_conflicts;
  results jsonb := '[]'::jsonb;
  stop boolean := false;
  incoming_qty bigint;
  incoming_product uuid;
  oversell_hold boolean;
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
    proof := jsonb_build_object(
      'event_id', incoming_id,
      'device_id', device.id,
      'generation', incoming_generation,
      'device_seq', seq,
      'payload_hash', hash
    );
    select * into prior from public.applied_events applied
    where applied.device_id = device.id and applied.generation = incoming_generation and applied.device_seq = seq;
    if prior.event_id is not null then
      if prior.event_id = incoming_id and prior.payload_hash = hash and prior.device_id = device.id and prior.generation = incoming_generation and prior.device_seq = seq then
        results := results || jsonb_build_array(proof || jsonb_build_object('status', 'duplicate'));
        continue;
      end if;
      raise exception 'sequence_conflict' using errcode = 'P0001';
    end if;
    select * into by_id from public.applied_events applied where applied.event_id = incoming_id;
    if by_id.event_id is not null then
      if by_id.device_id = device.id and by_id.generation = incoming_generation and by_id.device_seq = seq and by_id.payload_hash = hash then
        results := results || jsonb_build_array(proof || jsonb_build_object('status', 'duplicate'));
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
        results := results || jsonb_build_array(proof || jsonb_build_object('status', 'voided'));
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
    select * into conflict_row
    from public.stock_conflicts conflicts
    where conflicts.event_id = incoming_id
    order by conflicts.created_at
    limit 1;
    oversell_hold := coalesce(conflict_row.original_reason, conflict_row.reason) = 'batch_cannot_absorb'
      or (rejection.event_id is not null and rejection.reason = 'batch_cannot_absorb');
    if oversell_hold then
      incoming_qty := coalesce((ev->'payload'->>'quantity')::bigint, (ev->'payload'->>'counted')::bigint);
      incoming_product := nullif(ev->'payload'->>'product_id', '')::uuid;
      if rejection.payload_hash = hash
         or (
           conflict_row.id is not null
           and incoming_product is not distinct from conflict_row.original_product_id
           and incoming_qty is not distinct from conflict_row.original_quantity
         ) then
        if not exists (
          select 1 from public.stock_retry_authorizations authorized
          where authorized.device_id = device.id
            and authorized.generation = incoming_generation
            and authorized.device_seq = seq
            and authorized.event_id = incoming_id
            and authorized.payload_hash = hash
        ) then
          results := results || jsonb_build_array(proof || jsonb_build_object(
            'status', 'rejected',
            'reason', 'batch_cannot_absorb'
          ));
          stop := true;
          continue;
        end if;
      end if;
    end if;
    begin
      perform app_private.apply_event(ev, device.id);
      delete from public.sync_rejections rejected
      where rejected.device_id = device.id and rejected.generation = incoming_generation and rejected.device_seq = seq;
      perform app_private.resolve_stock_conflict(incoming_id, null, 'applied');
      insert into public.applied_events (event_id, device_id, generation, device_seq, event_type, payload_hash)
      values (incoming_id, device.id, incoming_generation, seq, ev->>'type', hash);
      update public.kiosk_devices set last_applied_seq = seq where id = device.id;
      device.last_applied_seq := seq;
      results := results || jsonb_build_array(proof || jsonb_build_object('status', 'applied'));
    exception
      when sqlstate 'P0001' then
        if sqlerrm in ('stale_generation', 'missing_sequence', 'sequence_conflict', 'payload_conflict') then
          raise;
        end if;
        insert into public.sync_rejections (device_id, generation, device_seq, event_id, payload_hash, reason)
        values (device.id, incoming_generation, seq, incoming_id, hash, sqlerrm)
        on conflict (device_id, generation, device_seq) do update
        set event_id = excluded.event_id, payload_hash = excluded.payload_hash, reason = excluded.reason, created_at = pg_catalog.now();
        perform app_private.record_stock_conflict(ev, device.id, hash, sqlerrm);
        results := results || jsonb_build_array(proof || jsonb_build_object(
          'status', case when sqlerrm = 'version_conflict' then 'conflict' else 'rejected' end,
          'reason', sqlerrm
        ));
        stop := true;
      when sqlstate '22P02' or sqlstate '22003' or sqlstate '22007' or sqlstate '23502' or sqlstate '23514' then
        insert into public.sync_rejections (device_id, generation, device_seq, event_id, payload_hash, reason)
        values (device.id, incoming_generation, seq, incoming_id, hash, 'invalid_payload')
        on conflict (device_id, generation, device_seq) do update
        set event_id = excluded.event_id, payload_hash = excluded.payload_hash, reason = excluded.reason, created_at = pg_catalog.now();
        results := results || jsonb_build_array(proof || jsonb_build_object('status', 'rejected', 'reason', 'invalid_payload'));
        stop := true;
    end;
  end loop;
  return jsonb_build_object('ok', true, 'results', results);
end;
$$;

create or replace function public.admin_authorize_stock_retry(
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
  rejection public.sync_rejections;
  conflict_row public.stock_conflicts;
begin
  actor := app_private.require_active_admin();
  if p_reason is null or length(btrim(p_reason)) = 0 then
    return jsonb_build_object('ok', false, 'error', 'Add a reason.');
  end if;
  select * into rejection
  from public.sync_rejections rejected
  where rejected.device_id = p_device_id
    and rejected.generation = p_generation
    and rejected.device_seq = p_seq;
  if rejection.event_id is null then
    return jsonb_build_object('ok', false, 'error', 'missing_rejection');
  end if;
  insert into public.stock_retry_authorizations (
    device_id, generation, device_seq, event_id, payload_hash, actor_profile_id, reason
  ) values (
    rejection.device_id, rejection.generation, rejection.device_seq, rejection.event_id, rejection.payload_hash, actor.id, btrim(p_reason)
  )
  on conflict (device_id, generation, device_seq, event_id, payload_hash) do nothing;
  select * into conflict_row
  from public.stock_conflicts conflicts
  where conflicts.event_id = rejection.event_id
  order by conflicts.created_at
  limit 1;
  if conflict_row.original_payload_hash is not null
     and conflict_row.original_payload_hash is distinct from rejection.payload_hash then
    insert into public.stock_retry_authorizations (
      device_id, generation, device_seq, event_id, payload_hash, actor_profile_id, reason
    ) values (
      rejection.device_id, rejection.generation, rejection.device_seq, rejection.event_id, conflict_row.original_payload_hash, actor.id, btrim(p_reason)
    )
    on conflict (device_id, generation, device_seq, event_id, payload_hash) do nothing;
  end if;
  update public.stock_conflicts
  set retry_authorized_at = pg_catalog.now(),
      retry_authorized_by = actor.id,
      retry_reason = btrim(p_reason)
  where event_id = rejection.event_id and status = 'open';
  return jsonb_build_object('ok', true, 'event_id', rejection.event_id, 'payload_hash', rejection.payload_hash);
end;
$$;

create or replace function public.admin_resolve_stock_conflict(p_conflict_id uuid, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor public.profiles;
  conflict_row public.stock_conflicts;
begin
  actor := app_private.require_active_admin();
  if p_reason is null or length(btrim(p_reason)) = 0 then
    return jsonb_build_object('ok', false, 'error', 'Add a reason.');
  end if;
  select * into conflict_row
  from public.stock_conflicts
  where id = p_conflict_id
  for update;
  if conflict_row.id is null then
    return jsonb_build_object('ok', false, 'error', 'missing_conflict');
  end if;
  if conflict_row.status = 'resolved' then
    return jsonb_build_object('ok', false, 'error', 'already_resolved');
  end if;
  if exists (
    select 1 from public.sync_rejections rejected
    where rejected.event_id = conflict_row.event_id
  ) or (
    not exists (
      select 1 from public.applied_events applied
      where applied.event_id = conflict_row.event_id
    )
    and not exists (
      select 1 from public.sequence_voids voids
      where voids.rejected_event_id = conflict_row.event_id
    )
  ) then
    return jsonb_build_object('ok', false, 'error', 'unsupported_resolution');
  end if;
  update public.stock_conflicts
  set status = 'resolved',
      resolution_actor = actor.id,
      resolution_reason = btrim(p_reason),
      resolved_at = pg_catalog.now()
  where id = p_conflict_id and status = 'open';
  if not found then
    return jsonb_build_object('ok', false, 'error', 'already_resolved');
  end if;
  return jsonb_build_object('ok', true);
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
  -- Keep the contiguous global stream. Ineligible business payloads are redacted.
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', queued.id,
    'cursor', queued.cursor,
    'command_type', queued.command_type,
    'payload', case
      when queued.command_type = 'device_revoked' then queued.payload
      when app_private.command_ack_eligible(device, queued) then queued.payload
      else '{}'::jsonb
    end,
    'base_version', case
      when queued.command_type = 'device_revoked' then queued.base_version
      when app_private.command_ack_eligible(device, queued) then queued.base_version
      else null
    end,
    'payload_version', queued.payload_version,
    'created_at', queued.created_at,
    'audience_device_id', queued.audience_device_id,
    'eligible', app_private.command_ack_eligible(device, queued)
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

create or replace function app_private.declaration_sequence_error(
  p_device public.kiosk_devices,
  p_last_applied bigint,
  p_last_acked bigint,
  p_pending integer,
  p_rejected integer,
  p_held integer,
  p_conflict integer
)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  cloud_rejected integer;
  cloud_conflicts integer;
begin
  if p_last_applied is null or p_last_acked is null
     or p_pending is null or p_rejected is null or p_held is null or p_conflict is null then
    return 'invalid_declaration';
  end if;
  if p_last_applied > p_device.last_applied_seq then
    return 'future_sequence';
  end if;
  if p_last_applied < p_device.last_applied_seq then
    return 'stale_sequence';
  end if;
  if p_last_acked > p_last_applied then
    return 'contradictory_sequence';
  end if;
  if p_pending = 0 and p_last_acked is distinct from p_last_applied then
    return 'contradictory_sequence';
  end if;
  select count(*)::integer into cloud_rejected
  from public.sync_rejections rejected
  where rejected.device_id = p_device.id
    and rejected.generation = p_device.generation;
  select count(*)::integer into cloud_conflicts
  from public.stock_conflicts conflicts
  where conflicts.device_id = p_device.id
    and conflicts.status = 'open';
  if p_pending = 0 and (p_rejected > 0 or p_held > 0 or p_conflict > 0 or cloud_rejected > 0 or cloud_conflicts > 0) then
    return 'empty_claim_contradicted';
  end if;
  if p_rejected < cloud_rejected or p_conflict < cloud_conflicts then
    return 'contradictory_counts';
  end if;
  return null;
end;
$$;

create or replace function public.sync_declare_queue(p_declaration jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  device public.kiosk_devices;
  current_row public.device_declarations;
  close_row public.closing_days;
  freshness integer;
  incoming_seq bigint;
  incoming_generation integer;
  incoming_date date;
  incoming_attempt bigint;
  pending_count integer;
  rejected_count integer;
  held_count integer;
  conflict_count integer;
  last_applied bigint;
  last_acked bigint;
  sequence_error text;
begin
  device := app_private.require_declaring_device();
  if p_declaration is null or jsonb_typeof(p_declaration) is distinct from 'object' then
    return jsonb_build_object('ok', false, 'error', 'invalid_declaration');
  end if;
  if p_declaration ? 'device_id' and nullif(p_declaration->>'device_id', '') is not null
     and (p_declaration->>'device_id')::uuid is distinct from device.id then
    return jsonb_build_object('ok', false, 'error', 'device_mismatch');
  end if;
  incoming_generation := (p_declaration->>'generation')::integer;
  incoming_seq := (p_declaration->>'declaration_seq')::bigint;
  incoming_date := (p_declaration->>'business_date')::date;
  incoming_attempt := coalesce((p_declaration->>'close_attempt')::bigint, 0);
  last_applied := (p_declaration->>'last_applied_seq')::bigint;
  last_acked := (p_declaration->>'last_acked_seq')::bigint;
  pending_count := (p_declaration->>'pending_count')::integer;
  rejected_count := (p_declaration->>'rejected_count')::integer;
  held_count := (p_declaration->>'held_count')::integer;
  conflict_count := (p_declaration->>'conflict_count')::integer;
  if incoming_generation is null or incoming_seq is null or incoming_seq < 1
     or incoming_date is null or last_applied is null or last_acked is null
     or pending_count is null or rejected_count is null or held_count is null or conflict_count is null then
    insert into public.device_declaration_history (device_id, generation, declaration_seq, business_date, close_attempt, payload, accepted, reject_reason)
    values (device.id, coalesce(incoming_generation, device.generation), coalesce(incoming_seq, 0), incoming_date, incoming_attempt, p_declaration, false, 'invalid_declaration');
    return jsonb_build_object('ok', false, 'error', 'invalid_declaration');
  end if;
  if incoming_generation is distinct from device.generation then
    insert into public.device_declaration_history (device_id, generation, declaration_seq, business_date, close_attempt, payload, accepted, reject_reason)
    values (device.id, incoming_generation, incoming_seq, incoming_date, incoming_attempt, p_declaration, false, 'stale_generation');
    return jsonb_build_object('ok', false, 'error', 'stale_generation');
  end if;
  select * into close_row
  from public.closing_days
  where business_date = incoming_date
  for update;
  if close_row.business_date is null then
    if incoming_attempt <> 0 then
      insert into public.device_declaration_history (device_id, generation, declaration_seq, business_date, close_attempt, payload, accepted, reject_reason)
      values (device.id, incoming_generation, incoming_seq, incoming_date, incoming_attempt, p_declaration, false, 'wrong_attempt');
      return jsonb_build_object('ok', false, 'error', 'wrong_attempt');
    end if;
  elsif incoming_attempt is distinct from close_row.record_version then
    insert into public.device_declaration_history (device_id, generation, declaration_seq, business_date, close_attempt, payload, accepted, reject_reason)
    values (device.id, incoming_generation, incoming_seq, incoming_date, incoming_attempt, p_declaration, false, 'wrong_attempt');
    return jsonb_build_object('ok', false, 'error', 'wrong_attempt');
  end if;
  select * into current_row
  from public.device_declarations
  where device_id = device.id and generation = device.generation
  for update;
  if current_row.device_id is not null and incoming_seq <= current_row.declaration_seq then
    insert into public.device_declaration_history (device_id, generation, declaration_seq, business_date, close_attempt, payload, accepted, reject_reason)
    values (device.id, incoming_generation, incoming_seq, incoming_date, incoming_attempt, p_declaration, false, 'stale_declaration');
    return jsonb_build_object('ok', false, 'error', 'stale_declaration');
  end if;
  sequence_error := app_private.declaration_sequence_error(
    device, last_applied, last_acked, pending_count, rejected_count, held_count, conflict_count
  );
  if sequence_error is not null then
    insert into public.device_declaration_history (device_id, generation, declaration_seq, business_date, close_attempt, payload, accepted, reject_reason)
    values (device.id, incoming_generation, incoming_seq, incoming_date, incoming_attempt, p_declaration, false, sequence_error);
    return jsonb_build_object('ok', false, 'error', sequence_error);
  end if;
  select declaration_freshness_minutes into freshness from public.app_settings where id = 1;
  insert into public.device_declarations (
    device_id, generation, declaration_seq, business_date, close_attempt,
    last_applied_seq, last_acked_seq, pending_count, rejected_count, held_count, conflict_count,
    declared_at, freshness_expires_at
  ) values (
    device.id, device.generation, incoming_seq, incoming_date, incoming_attempt,
    last_applied, last_acked, pending_count, rejected_count, held_count, conflict_count,
    pg_catalog.now(), pg_catalog.now() + make_interval(mins => freshness)
  )
  on conflict (device_id, generation) do update
  set declaration_seq = excluded.declaration_seq,
      business_date = excluded.business_date,
      close_attempt = excluded.close_attempt,
      last_applied_seq = excluded.last_applied_seq,
      last_acked_seq = excluded.last_acked_seq,
      pending_count = excluded.pending_count,
      rejected_count = excluded.rejected_count,
      held_count = excluded.held_count,
      conflict_count = excluded.conflict_count,
      declared_at = excluded.declared_at,
      freshness_expires_at = excluded.freshness_expires_at;
  insert into public.device_declaration_history (device_id, generation, declaration_seq, business_date, close_attempt, payload, accepted, reject_reason)
  values (device.id, incoming_generation, incoming_seq, incoming_date, incoming_attempt, p_declaration, true, null);
  return jsonb_build_object('ok', true, 'declaration_seq', incoming_seq, 'device_id', device.id, 'generation', device.generation);
end;
$$;

create or replace function public.sync_business_status(p_business_date date default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_date date := coalesce(p_business_date, app_private.manila_today());
  close_row public.closing_days;
  eligible integer;
  unknown_devices integer := 0;
  pending_devices integer := 0;
  stale_devices integer := 0;
  open_conflicts integer;
  close_uploaded boolean := false;
  known_pending boolean := false;
  unknown_device boolean := false;
  unresolved boolean := false;
  historical jsonb;
  current_freshness text := 'unknown';
  business_synced boolean := false;
  confirmation public.business_sync_confirmations;
begin
  perform app_private.require_status_reader();
  select * into close_row from public.closing_days where business_date = target_date;
  close_uploaded := close_row.business_date is not null and close_row.day_status = 'closed';
  select count(*)::integer into eligible
  from public.kiosk_devices devices
  where devices.device_class = 'windows_kiosk'
    and devices.activation_state = 'active'
    and devices.revoked_at is null
    and devices.origin_enabled;
  select count(*)::integer into open_conflicts
  from public.stock_conflicts conflicts
  where conflicts.status = 'open';
  unresolved := open_conflicts > 0
    or exists (select 1 from public.sync_rejections);
  if eligible = 0 then
    unknown_device := true;
  else
    select
      count(*) filter (
        where declared.device_id is null
           or declared.business_date is distinct from target_date
           or (close_uploaded and declared.close_attempt is distinct from close_row.record_version)
           or app_private.declaration_sequence_error(
                devices,
                declared.last_applied_seq,
                declared.last_acked_seq,
                declared.pending_count,
                declared.rejected_count,
                declared.held_count,
                declared.conflict_count
              ) is not null
      )::integer,
      count(*) filter (
        where declared.device_id is not null
          and declared.freshness_expires_at <= pg_catalog.now()
      )::integer,
      count(*) filter (
        where declared.device_id is not null
          and (
            declared.pending_count > 0
            or declared.rejected_count > 0
            or declared.held_count > 0
            or declared.conflict_count > 0
          )
      )::integer
    into unknown_devices, stale_devices, pending_devices
    from public.kiosk_devices devices
    left join public.device_declarations declared
      on declared.device_id = devices.id
     and declared.generation = devices.generation
    where devices.device_class = 'windows_kiosk'
      and devices.activation_state = 'active'
      and devices.revoked_at is null
      and devices.origin_enabled;
    unknown_device := unknown_devices > 0 or stale_devices > 0;
    known_pending := pending_devices > 0 or unresolved;
  end if;
  if unknown_device then
    current_freshness := case when stale_devices > 0 and unknown_devices = 0 then 'stale' else 'unknown' end;
  elsif known_pending or unresolved or not close_uploaded then
    current_freshness := 'pending';
  else
    current_freshness := 'current';
  end if;
  business_synced := close_uploaded
    and eligible > 0
    and not unknown_device
    and not known_pending
    and not unresolved
    and current_freshness = 'current';
  if business_synced then
    insert into public.business_sync_confirmations (business_date, close_attempt, facts)
    select target_date, close_row.record_version, jsonb_build_object('confirmed', true)
    where not exists (
      select 1 from public.business_sync_confirmations existing
      where existing.business_date = target_date
        and existing.close_attempt = close_row.record_version
        and existing.superseded_at is null
    );
  end if;
  select * into confirmation
  from public.business_sync_confirmations existing
  where existing.business_date = target_date
  order by existing.confirmed_at desc
  limit 1;
  historical := case
    when confirmation.id is null then null
    else jsonb_build_object(
      'confirmed_at', confirmation.confirmed_at,
      'close_attempt', confirmation.close_attempt,
      'superseded', confirmation.superseded_at is not null or not business_synced
    )
  end;
  return jsonb_build_object(
    'business_date', target_date,
    'close_uploaded', close_uploaded,
    'close_attempt', close_row.record_version,
    'known_pending', known_pending,
    'unknown_device', unknown_device,
    'unresolved_conflicts', unresolved,
    'historical_confirmation', historical,
    'current_freshness', current_freshness,
    'eligible_origin_devices', eligible,
    'business_synced', business_synced
  );
end;
$$;

revoke all on function app_private.apply_inbound(uuid, uuid, bigint, text, date, text, text, text) from public, anon, authenticated;
revoke all on function app_private.record_stock_conflict(jsonb, uuid, text, text) from public, anon, authenticated;
revoke all on function app_private.begin_adjustment_apply(uuid, uuid, uuid, bigint, text) from public, anon, authenticated;
revoke all on function app_private.finish_adjustment_apply(uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function app_private.declaration_sequence_error(public.kiosk_devices, bigint, bigint, integer, integer, integer, integer) from public, anon, authenticated;
revoke all on function public.sync_push(jsonb) from public, anon;
revoke all on function public.sync_pull(bigint) from public, anon;
revoke all on function public.sync_declare_queue(jsonb) from public, anon;
revoke all on function public.sync_business_status(date) from public, anon;
revoke all on function public.admin_resolve_stock_conflict(uuid, text) from public, anon;
revoke all on function public.admin_authorize_stock_retry(uuid, integer, bigint, text) from public, anon;
grant execute on function public.sync_push(jsonb) to authenticated;
grant execute on function public.sync_pull(bigint) to authenticated;
grant execute on function public.sync_declare_queue(jsonb) to authenticated;
grant execute on function public.sync_business_status(date) to authenticated;
grant execute on function public.admin_resolve_stock_conflict(uuid, text) to authenticated;
grant execute on function public.admin_authorize_stock_retry(uuid, integer, bigint, text) to authenticated;
