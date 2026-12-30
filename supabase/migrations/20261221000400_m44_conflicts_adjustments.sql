-- M4.4 conflict recovery, D16 oversell retry authorization, and exactly-once
-- adjustment binding. Hosted filing still does not change quantity.
-- schema_version remains 1.

alter table public.adjustment_requests
  add column applied_event_id uuid unique,
  add column applied_device_id uuid references public.kiosk_devices (id),
  add column applied_at timestamptz;

alter table public.stock_conflicts
  add column original_quantity bigint,
  add column original_product_id uuid,
  add column retry_authorized_at timestamptz,
  add column retry_authorized_by uuid references public.profiles (id),
  add column retry_reason text;

create table public.stock_retry_authorizations (
  id uuid primary key default gen_random_uuid(),
  device_id uuid not null references public.kiosk_devices (id) on delete restrict,
  generation integer not null,
  device_seq bigint not null,
  event_id uuid not null,
  payload_hash text not null,
  actor_profile_id uuid not null references public.profiles (id),
  reason text not null,
  created_at timestamptz not null default pg_catalog.now(),
  unique (device_id, generation, device_seq, event_id, payload_hash)
);

alter table public.stock_retry_authorizations enable row level security;
alter table public.stock_retry_authorizations force row level security;
revoke all on table public.stock_retry_authorizations from public, anon, authenticated;
grant all on table public.stock_retry_authorizations to service_role;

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
  if p_reason not in ('batch_cannot_absorb', 'stale_revision', 'second_opening', 'adjustment_already_applied') then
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
    original_quantity, original_product_id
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
    product
  )
  on conflict (event_id) where status = 'open' do update
  set payload_hash = excluded.payload_hash,
      requested_quantity = excluded.requested_quantity,
      cloud_quantity = excluded.cloud_quantity,
      inventory_revision = excluded.inventory_revision,
      reason = excluded.reason;
end;
$$;

create or replace function app_private.resolve_stock_conflict(
  p_event_id uuid,
  p_actor uuid,
  p_reason text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.stock_conflicts
  set status = 'resolved',
      resolution_actor = p_actor,
      resolution_reason = p_reason,
      resolved_at = pg_catalog.now()
  where event_id = p_event_id
    and status = 'open';
end;
$$;

create or replace function app_private.begin_adjustment_apply(
  p_request uuid,
  p_event uuid,
  p_product uuid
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
  if request_row.product_id is distinct from p_product then
    raise exception 'adjustment_product_mismatch' using errcode = 'P0001';
  end if;
  if request_row.applied_event_id is not null and request_row.applied_event_id is distinct from p_event then
    raise exception 'adjustment_already_applied' using errcode = 'P0001';
  end if;
  if request_row.status = 'rejected' then
    raise exception 'adjustment_rejected' using errcode = 'P0001';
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
begin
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
  inbound_old text := $old$  if event_type in ('stock_receipt', 'stock_production') then$old$;
  inbound_new text := $new$  if payload ? 'request_id' and event_type in (
       'stock_receipt', 'stock_production', 'stock_damage', 'stock_spoilage',
       'stock_supplier_return', 'stock_manual_removal'
     ) then
    perform app_private.begin_adjustment_apply(
      (payload->>'request_id')::uuid,
      event_id,
      (payload->>'product_id')::uuid
    );
  end if;
  if event_type in ('stock_receipt', 'stock_production') then$new$;
  outbound_old text := $old$    perform app_private.apply_outbound(
      event_id, (payload->>'product_id')::uuid, (payload->>'quantity')::bigint,
      payload->>'note', event_type, nullif(payload->>'batch_id', '')::uuid
    );
  elsif event_type = 'stock_opening' then$old$;
  outbound_new text := $new$    perform app_private.apply_outbound(
      event_id, (payload->>'product_id')::uuid, (payload->>'quantity')::bigint,
      payload->>'note', event_type, nullif(payload->>'batch_id', '')::uuid
    );
    if payload ? 'request_id' then
      perform app_private.finish_adjustment_apply((payload->>'request_id')::uuid, event_id, p_device);
    end if;
  elsif event_type = 'stock_opening' then$new$;
  receipt_old text := $old$    perform app_private.commit_revision_touch();
  elsif event_type in ('stock_damage', 'stock_spoilage', 'stock_supplier_return', 'stock_manual_removal') then$old$;
  receipt_new text := $new$    perform app_private.commit_revision_touch();
    if payload ? 'request_id' then
      perform app_private.finish_adjustment_apply((payload->>'request_id')::uuid, event_id, p_device);
    end if;
  elsif event_type in ('stock_damage', 'stock_spoilage', 'stock_supplier_return', 'stock_manual_removal') then$new$;
  decision_old text := $old$  elsif event_type = 'adjustment_decision' then
    update public.adjustment_requests
    set status = case when (payload->>'accepted')::boolean then 'accepted' else 'rejected' end
    where id = (payload->>'request_id')::uuid and status = 'waiting';
    if not found then
      raise exception 'missing_request' using errcode = 'P0001';
    end if;$old$;
  decision_new text := $new$  elsif event_type = 'adjustment_decision' then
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
    end if;$new$;
begin
  select pg_get_functiondef('app_private.apply_event(jsonb,uuid)'::regprocedure) into source;
  if position(inbound_old in source) = 0
     or position(outbound_old in source) = 0
     or position(receipt_old in source) = 0
     or position(decision_old in source) = 0 then
    raise exception 'm4_4 apply_event source did not match';
  end if;
  source := replace(source, inbound_old, inbound_new);
  source := replace(source, outbound_old, outbound_new);
  source := replace(source, receipt_old, receipt_new);
  source := replace(source, decision_old, decision_new);
  execute source;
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
  proof jsonb;
  prior public.applied_events;
  by_id public.applied_events;
  rejection public.sync_rejections;
  conflict_row public.stock_conflicts;
  results jsonb := '[]'::jsonb;
  stop boolean := false;
  incoming_qty bigint;
  incoming_product uuid;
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
    if rejection.event_id is not null and rejection.reason = 'batch_cannot_absorb' then
      incoming_qty := coalesce((ev->'payload'->>'quantity')::bigint, (ev->'payload'->>'counted')::bigint);
      incoming_product := nullif(ev->'payload'->>'product_id', '')::uuid;
      select * into conflict_row
      from public.stock_conflicts conflicts
      where conflicts.event_id = incoming_id and conflicts.status = 'open';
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
  rejected_id uuid;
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
  select rejected.event_id into rejected_id
  from public.sync_rejections rejected
  where rejected.device_id = device.id and rejected.generation = p_generation and rejected.device_seq = p_seq;
  insert into public.sequence_voids (
    device_id, generation, device_seq, rejected_event_id, payload_hash, reason, actor_profile_id
  )
  select rejected.device_id, rejected.generation, rejected.device_seq, rejected.event_id, rejected.payload_hash, btrim(p_reason), actor.id
  from public.sync_rejections rejected
  where rejected.device_id = device.id and rejected.generation = p_generation and rejected.device_seq = p_seq;
  delete from public.sync_rejections rejected
  where rejected.device_id = device.id and rejected.generation = p_generation and rejected.device_seq = p_seq;
  update public.kiosk_devices set last_applied_seq = p_seq where id = device.id;
  perform app_private.resolve_stock_conflict(rejected_id, actor.id, btrim(p_reason));
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.admin_stock_conflicts()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform app_private.require_active_admin();
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', conflicts.id,
      'event_id', conflicts.event_id,
      'device_id', conflicts.device_id,
      'generation', conflicts.generation,
      'device_seq', conflicts.device_seq,
      'product_id', conflicts.product_id,
      'requested_quantity', conflicts.requested_quantity,
      'cloud_quantity', conflicts.cloud_quantity,
      'inventory_revision', conflicts.inventory_revision,
      'reason', conflicts.reason,
      'status', conflicts.status,
      'created_at', conflicts.created_at
    ) order by conflicts.created_at)
    from public.stock_conflicts conflicts
  ), '[]'::jsonb);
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
begin
  actor := app_private.require_active_admin();
  if p_reason is null or length(btrim(p_reason)) = 0 then
    return jsonb_build_object('ok', false, 'error', 'Add a reason.');
  end if;
  update public.stock_conflicts
  set status = 'resolved',
      resolution_actor = actor.id,
      resolution_reason = btrim(p_reason),
      resolved_at = pg_catalog.now()
  where id = p_conflict_id and status = 'open';
  if not found then
    return jsonb_build_object('ok', false, 'error', 'missing_conflict');
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function app_private.record_stock_conflict(jsonb, uuid, text, text) from public, anon, authenticated;
revoke all on function app_private.resolve_stock_conflict(uuid, uuid, text) from public, anon, authenticated;
revoke all on function app_private.begin_adjustment_apply(uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function app_private.finish_adjustment_apply(uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.sync_push(jsonb) from public, anon;
revoke all on function public.admin_void_sequence(uuid, integer, bigint, text) from public, anon;
revoke all on function public.admin_stock_conflicts() from public, anon;
revoke all on function public.admin_authorize_stock_retry(uuid, integer, bigint, text) from public, anon;
revoke all on function public.admin_resolve_stock_conflict(uuid, text) from public, anon;
grant execute on function public.sync_push(jsonb) to authenticated;
grant execute on function public.admin_void_sequence(uuid, integer, bigint, text) to authenticated;
grant execute on function public.admin_stock_conflicts() to authenticated;
grant execute on function public.admin_authorize_stock_retry(uuid, integer, bigint, text) to authenticated;
grant execute on function public.admin_resolve_stock_conflict(uuid, text) to authenticated;
