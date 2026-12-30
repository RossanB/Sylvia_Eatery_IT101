-- Item 6 administrator Android origin authorization.
-- Historical migrations stay unchanged. schema_version remains 1.
-- Read authorization and operational origin authorization are separate.
-- Staff Android origin stays refused. Windows kiosk rights stay unchanged.

alter table public.kiosk_devices
  drop constraint if exists kiosk_devices_origin_requires_active_kiosk;
alter table public.kiosk_devices
  add constraint kiosk_devices_origin_requires_active_origin_class check (
    not origin_enabled
    or (
      activation_state = 'active'
      and revoked_at is null
      and device_class in ('windows_kiosk', 'admin_android')
    )
  );

update public.kiosk_devices
set origin_enabled = true
where device_class = 'admin_android'
  and activation_state = 'active'
  and revoked_at is null
  and origin_enabled = false;

create or replace function app_private.require_android_device(p_class text)
returns public.kiosk_devices
language plpgsql
security definer
set search_path = ''
as $$
declare
  device public.kiosk_devices;
  bound public.profiles;
begin
  if not app_private.session_is_current() then
    raise exception 'device_unauthorized' using errcode = '42501';
  end if;
  select * into device
  from public.kiosk_devices
  where auth_user_id = auth.uid()
  for update;
  if device.id is null
     or device.revoked_at is not null
     or device.activation_state is distinct from 'active'
     or device.device_class is distinct from p_class
     or device.bound_profile_id is null
     or device.bound_credential_epoch is null then
    raise exception 'device_unauthorized' using errcode = '42501';
  end if;
  select * into bound
  from public.profiles
  where id = device.bound_profile_id;
  if bound.id is null
     or bound.disabled_at is not null
     or bound.credential_epoch is distinct from device.bound_credential_epoch
     or (p_class = 'admin_android' and bound.role is distinct from 'admin')
     or (p_class = 'staff_android' and bound.role is distinct from 'staff') then
    raise exception 'device_unauthorized' using errcode = '42501';
  end if;
  return device;
end;
$$;

create or replace function app_private.require_android_origin()
returns public.kiosk_devices
language plpgsql
security definer
set search_path = ''
as $$
declare
  device public.kiosk_devices;
begin
  device := app_private.require_android_device('admin_android');
  if not device.origin_enabled then
    raise exception 'origin_disabled' using errcode = 'P0001';
  end if;
  return device;
end;
$$;

create or replace function public.admin_approve_device_registration(
  p_request_id uuid,
  p_device_class text,
  p_profile_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor public.profiles;
  request_row public.device_registration_requests;
  device public.kiosk_devices;
  target public.profiles;
  chosen_profile uuid;
  chosen_class text;
  origin_on boolean;
begin
  actor := app_private.require_active_admin();
  perform app_private.expire_stale_registrations();
  select * into request_row
  from public.device_registration_requests
  where id = p_request_id
  for update;
  if request_row.id is null then
    return jsonb_build_object('ok', false, 'error', 'missing_request');
  end if;
  if request_row.status = 'approved' then
    select * into device from public.kiosk_devices where id = request_row.device_id;
    if device.activation_state = 'active'
       and device.revoked_at is null
       and device.device_class is not distinct from coalesce(p_device_class, device.device_class)
       and device.bound_profile_id is not distinct from coalesce(p_profile_id, device.bound_profile_id) then
      return jsonb_build_object('ok', true, 'device_id', device.id, 'duplicate', true);
    end if;
    return jsonb_build_object('ok', false, 'error', 'approval_conflict');
  end if;
  if request_row.status is distinct from 'pending' then
    return jsonb_build_object('ok', false, 'error', 'request_not_pending');
  end if;
  if request_row.approval_expires_at <= pg_catalog.now() then
    perform app_private.close_registration_request(request_row.id, 'expired', 'registration_expired', actor.id);
    return jsonb_build_object('ok', false, 'error', 'request_expired');
  end if;
  if request_row.device_id is null then
    return jsonb_build_object('ok', false, 'error', 'device_unclaimed');
  end if;
  chosen_profile := coalesce(request_row.intended_profile_id, p_profile_id);
  if request_row.intended_profile_id is not null
     and p_profile_id is not null
     and p_profile_id is distinct from request_row.intended_profile_id then
    return jsonb_build_object('ok', false, 'error', 'binding_mismatch');
  end if;
  chosen_class := coalesce(p_device_class, request_row.requested_class);
  if chosen_class not in ('admin_android', 'staff_android') or chosen_profile is null then
    return jsonb_build_object('ok', false, 'error', 'approval_incomplete');
  end if;
  select * into target from public.profiles where id = chosen_profile for update;
  if target.id is null or target.disabled_at is not null then
    perform app_private.close_registration_request(request_row.id, 'cancelled', 'registration_cancelled', actor.id);
    return jsonb_build_object('ok', false, 'error', 'profile_unavailable');
  end if;
  if (chosen_class = 'admin_android' and target.role is distinct from 'admin')
     or (chosen_class = 'staff_android' and target.role is distinct from 'staff') then
    return jsonb_build_object('ok', false, 'error', 'binding_mismatch');
  end if;
  select * into device from public.kiosk_devices where id = request_row.device_id for update;
  if device.id is null
     or device.revoked_at is not null
     or device.device_class = 'windows_kiosk'
     or device.activation_state is distinct from 'pending' then
    perform app_private.close_registration_request(request_row.id, 'cancelled', 'registration_cancelled', actor.id);
    return jsonb_build_object('ok', false, 'error', 'device_unavailable');
  end if;
  origin_on := chosen_class = 'admin_android';
  update public.kiosk_devices
  set device_class = chosen_class,
      activation_state = 'active',
      origin_enabled = origin_on,
      bound_profile_id = target.id,
      bound_credential_epoch = target.credential_epoch,
      label = request_row.label
  where id = device.id;
  update public.device_registration_requests
  set status = 'approved',
      intended_profile_id = target.id,
      requested_class = chosen_class,
      decided_at = pg_catalog.now(),
      decided_by_profile_id = actor.id,
      pairing_code_hash = null
  where id = request_row.id;
  perform app_private.write_device_audit(
    'registration_approved', device.id, request_row.id, actor.id, target.id, chosen_class,
    jsonb_build_object('origin', request_row.request_origin)
  );
  return jsonb_build_object(
    'ok', true,
    'device_id', device.id,
    'device_class', chosen_class,
    'bound_profile_id', target.id,
    'origin_enabled', origin_on
  );
end;
$$;

do $$
declare
  source text;
  origin_old text := $old$      where devices.id = p_device
        and devices.device_class = 'windows_kiosk'
        and devices.activation_state = 'active'
        and devices.revoked_at is null
        and devices.origin_enabled$old$;
  origin_new text := $new$      where devices.id = p_device
        and devices.activation_state = 'active'
        and devices.revoked_at is null
        and devices.origin_enabled
        and (
          devices.device_class = 'windows_kiosk'
          or (
            devices.device_class = 'admin_android'
            and event_type not in (
              'attendance_clock_in', 'attendance_clock_out', 'attendance_break_start', 'attendance_break_end'
            )
          )
        )$new$;
begin
  select pg_get_functiondef('app_private.apply_event(jsonb,uuid)'::regprocedure) into source;
  if position(origin_old in source) = 0 then
    raise exception 'item6 apply_event origin source did not match';
  end if;
  execute replace(source, origin_old, origin_new);
end;
$$;

create or replace function public.sync_admin_android_dataset()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  device public.kiosk_devices;
begin
  device := app_private.require_android_device('admin_android');
  return jsonb_build_object(
    'device_id', device.id,
    'generation', device.generation,
    'last_applied_seq', device.last_applied_seq,
    'dataset', 'admin_android',
    'bound_profile_id', device.bound_profile_id,
    'origin_enabled', device.origin_enabled,
    'server_time', pg_catalog.now(),
    'products', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', products.id, 'sku', products.sku, 'name', products.name, 'status', products.status,
        'base_unit', products.base_unit, 'track_stock', products.track_stock,
        'selling_price_centavos', products.selling_price_centavos,
        'barcode', products.barcode, 'record_version', products.record_version,
        'review_note', products.review_note, 'source_label', products.source_label,
        'category', categories.name
      ) order by products.name, products.id)
      from public.products products
      left join public.categories categories on categories.id = products.category_id
    ), '[]'::jsonb),
    'balances', coalesce((
      select jsonb_agg(jsonb_build_object(
        'product_id', balances.product_id, 'quantity', balances.quantity,
        'has_baseline', balances.has_baseline, 'inventory_revision', balances.inventory_revision
      ))
      from public.stock_balances balances
    ), '[]'::jsonb),
    'batches', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', batches.id, 'product_id', batches.product_id, 'quantity', batches.quantity,
        'expires_on', batches.expires_on, 'blocked', batches.blocked, 'created_at', batches.received_at
      ))
      from public.stock_batches batches
    ), '[]'::jsonb),
    'movements', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', movements.id, 'event_id', movements.event_id, 'product_id', movements.product_id,
        'movement_type', movements.movement_type, 'quantity', movements.quantity, 'direction', movements.direction,
        'note', movements.note, 'batch_id', movements.batch_id, 'affects_balance', movements.affects_balance,
        'created_at', movements.created_at
      ) order by movements.created_at desc)
      from public.stock_movements movements
    ), '[]'::jsonb),
    'counts', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', submissions.id, 'product_id', submissions.product_id, 'counted', submissions.counted,
        'inventory_revision', submissions.inventory_revision, 'status', submissions.status,
        'created_at', submissions.created_at
      ))
      from public.count_submissions submissions
    ), '[]'::jsonb),
    'costs', coalesce((
      select jsonb_agg(jsonb_build_object(
        'product_id', costs.product_id, 'cost_centavos', costs.cost_centavos
      ))
      from public.product_costs costs
    ), '[]'::jsonb),
    'aliases', coalesce((
      select jsonb_agg(jsonb_build_object('product_id', aliases.product_id, 'alias', aliases.alias))
      from public.product_aliases aliases
    ), '[]'::jsonb),
    'units', coalesce((
      select jsonb_agg(jsonb_build_object(
        'product_id', units.product_id, 'label', units.label, 'factor', units.factor
      ))
      from public.product_units units
    ), '[]'::jsonb),
    'suppliers', coalesce((
      select jsonb_agg(jsonb_build_object('id', suppliers.id, 'name', suppliers.name) order by suppliers.name)
      from public.suppliers suppliers
    ), '[]'::jsonb),
    'employees', coalesce((
      select jsonb_agg(jsonb_build_object(
        'employee_id', employees.id, 'profile_id', profiles.id, 'display_name', profiles.display_name,
        'role', profiles.role, 'disabled', profiles.disabled_at is not null
      ) order by profiles.display_name)
      from public.employees employees
      join public.profiles profiles on profiles.id = employees.profile_id
    ), '[]'::jsonb),
    'conflicts', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', conflicts.id, 'device_id', conflicts.device_id, 'status', conflicts.status,
        'reason', conflicts.reason, 'event_id', conflicts.event_id
      ))
      from public.stock_conflicts conflicts
    ), '[]'::jsonb),
    'devices', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', devices.id,
        'label', devices.label,
        'device_class', devices.device_class,
        'activation_state', devices.activation_state,
        'origin_enabled', devices.origin_enabled,
        'bound_profile_id', devices.bound_profile_id,
        'generation', devices.generation,
        'revoked', devices.revoked_at is not null
      ) order by devices.created_at, devices.id)
      from public.kiosk_devices devices
    ), '[]'::jsonb)
  );
end;
$$;

create or replace function public.sync_device_access_status()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  device public.kiosk_devices;
  bound public.profiles;
  access_state text;
  reason text;
begin
  if auth.uid() is null or not app_private.session_is_current() then
    raise exception 'device_unauthorized' using errcode = '42501';
  end if;
  select * into device from public.kiosk_devices where auth_user_id = auth.uid();
  if device.id is null then
    raise exception 'device_unauthorized' using errcode = '42501';
  end if;
  if device.bound_profile_id is not null then
    select * into bound from public.profiles where id = device.bound_profile_id;
  end if;
  if device.revoked_at is not null then
    access_state := 'denied';
    reason := 'revoked';
  elsif device.activation_state = 'disabled' then
    access_state := 'denied';
    reason := 'disabled';
  elsif device.activation_state = 'pending' or device.device_class = 'unclassified' then
    access_state := 'pending';
    reason := 'pending';
  elsif bound.id is not null and (bound.disabled_at is not null or bound.credential_epoch is distinct from device.bound_credential_epoch) then
    access_state := 'denied';
    reason := 'credential_stale';
  elsif device.activation_state = 'active' then
    access_state := 'active';
    reason := 'active';
  else
    access_state := 'denied';
    reason := 'unauthorized';
  end if;
  return jsonb_build_object(
    'device_id', device.id,
    'activation_state', device.activation_state,
    'revoked', device.revoked_at is not null,
    'device_class', device.device_class,
    'origin_enabled', device.origin_enabled,
    'access', access_state,
    'reason', reason
  );
end;
$$;

create or replace function public.sync_android_push(p_events jsonb)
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
  event_type text;
begin
  if jsonb_typeof(p_events) <> 'array' then
    raise exception 'invalid_batch' using errcode = 'P0001';
  end if;
  device := app_private.require_android_origin();
  for ev in select value from jsonb_array_elements(p_events) loop
    if stop then
      results := results || jsonb_build_array(jsonb_build_object('event_id', ev->>'event_id', 'status', 'not_attempted'));
      continue;
    end if;
    event_type := ev->>'type';
    if event_type is null or event_type not in (
      'stock_receipt', 'stock_production', 'stock_damage', 'stock_spoilage',
      'stock_supplier_return', 'stock_manual_removal', 'stock_opening',
      'stock_count_adjustment', 'stock_reversal',
      'price_change', 'cost_change', 'draft_upsert', 'product_upsert'
    ) then
      results := results || jsonb_build_array(jsonb_build_object('event_id', ev->>'event_id', 'status', 'rejected', 'reason', 'forbidden_event'));
      stop := true;
      continue;
    end if;
    if (ev->>'actor_profile_id')::uuid is distinct from device.bound_profile_id then
      results := results || jsonb_build_array(jsonb_build_object('event_id', ev->>'event_id', 'status', 'rejected', 'reason', 'actor_mismatch'));
      stop := true;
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

create or replace function app_private.require_declaring_device()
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
  where auth_user_id = auth.uid();
  if device.device_class = 'windows_kiosk' then
    device := app_private.require_device();
    if not device.origin_enabled then
      raise exception 'device_unauthorized' using errcode = '42501';
    end if;
    return device;
  end if;
  return app_private.require_android_origin();
end;
$$;

create or replace function app_private.require_status_reader()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if app_private.is_active_device() then
    return;
  end if;
  begin
    perform app_private.require_android_device('admin_android');
    return;
  exception
    when insufficient_privilege then
      null;
  end;
  perform app_private.require_active_admin();
end;
$$;

create or replace function app_private.business_sync_facts(p_business_date date)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_date date := coalesce(p_business_date, app_private.manila_today());
  close_row public.closing_days;
  eligible integer;
  missing_devices integer := 0;
  stale_devices integer := 0;
  pending_devices integer := 0;
  rejected_devices integer := 0;
  open_conflicts integer;
  cloud_rejections integer;
  close_uploaded boolean := false;
  known_pending boolean := false;
  unknown_device boolean := false;
  unresolved boolean := false;
  missing_declarations boolean := false;
  stale_declarations boolean := false;
  rejected_or_held boolean := false;
  outstanding_work boolean := false;
  current_freshness text := 'unknown';
  business_synced boolean := false;
begin
  select * into close_row
  from public.closing_days
  where business_date = target_date
  for update;
  close_uploaded := close_row.business_date is not null and close_row.day_status = 'closed';
  select count(*)::integer into eligible
  from public.kiosk_devices devices
  where devices.device_class in ('windows_kiosk', 'admin_android')
    and devices.activation_state = 'active'
    and devices.revoked_at is null
    and devices.origin_enabled;
  select count(*)::integer into open_conflicts
  from public.stock_conflicts conflicts
  where conflicts.status = 'open';
  select count(*)::integer into cloud_rejections
  from public.sync_rejections rejected
  join public.kiosk_devices devices on devices.id = rejected.device_id
  where rejected.generation = devices.generation;
  unresolved := open_conflicts > 0 or cloud_rejections > 0;
  if eligible = 0 then
    unknown_device := true;
    missing_declarations := true;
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
          and declared.pending_count > 0
      )::integer,
      count(*) filter (
        where declared.device_id is not null
          and (
            declared.rejected_count > 0
            or declared.held_count > 0
            or declared.conflict_count > 0
          )
      )::integer
    into missing_devices, stale_devices, pending_devices, rejected_devices
    from public.kiosk_devices devices
    left join public.device_declarations declared
      on declared.device_id = devices.id
     and declared.generation = devices.generation
    where devices.device_class in ('windows_kiosk', 'admin_android')
      and devices.activation_state = 'active'
      and devices.revoked_at is null
      and devices.origin_enabled;
    missing_declarations := missing_devices > 0;
    stale_declarations := stale_devices > 0;
    rejected_or_held := rejected_devices > 0 or unresolved;
    outstanding_work := pending_devices > 0 or rejected_or_held;
    unknown_device := missing_declarations or stale_declarations;
    known_pending := outstanding_work or unresolved;
  end if;
  if unknown_device then
    current_freshness := case when stale_declarations and not missing_declarations then 'stale' else 'unknown' end;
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
  return jsonb_build_object(
    'business_date', target_date,
    'close_uploaded', close_uploaded,
    'close_attempt', close_row.record_version,
    'day_status', close_row.day_status,
    'legacy_sync_status', close_row.sync_status,
    'known_pending', known_pending,
    'unknown_device', unknown_device,
    'unresolved_conflicts', unresolved,
    'missing_declarations', missing_declarations,
    'stale_declarations', stale_declarations,
    'rejected_or_held', rejected_or_held,
    'outstanding_work', outstanding_work,
    'current_freshness', current_freshness,
    'eligible_origin_devices', eligible,
    'business_synced', business_synced
  );
end;
$$;

revoke all on function app_private.require_android_origin() from public, anon, authenticated;
revoke all on function app_private.require_declaring_device() from public, anon, authenticated;
revoke all on function app_private.require_status_reader() from public, anon, authenticated;
revoke all on function app_private.business_sync_facts(date) from public, anon, authenticated;
revoke all on function public.sync_android_push(jsonb) from public, anon;
grant execute on function public.sync_android_push(jsonb) to authenticated;
grant execute on function public.admin_approve_device_registration(uuid, text, uuid) to authenticated;
grant execute on function public.sync_admin_android_dataset() to authenticated;
grant execute on function public.sync_device_access_status() to authenticated;
