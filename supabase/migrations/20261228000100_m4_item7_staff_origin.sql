-- Item 7 employee Android origin authorization.
-- Historical migrations stay unchanged. schema_version remains 1.
-- Staff Android origin is limited to the authorized attendance and stock events.
-- Administrator Android origin, Windows kiosk rights, and staff dataset confidentiality stay in force.

alter table public.kiosk_devices
  drop constraint if exists kiosk_devices_origin_requires_active_origin_class;
alter table public.kiosk_devices
  add constraint kiosk_devices_origin_requires_active_origin_class check (
    not origin_enabled
    or (
      activation_state = 'active'
      and revoked_at is null
      and device_class in ('windows_kiosk', 'admin_android', 'staff_android')
    )
  );

update public.kiosk_devices
set origin_enabled = true
where device_class = 'staff_android'
  and activation_state = 'active'
  and revoked_at is null
  and bound_profile_id is not null
  and origin_enabled = false;

create or replace function app_private.require_android_origin()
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
  if device.device_class = 'admin_android' then
    device := app_private.require_android_device('admin_android');
  elsif device.device_class = 'staff_android' then
    device := app_private.require_android_device('staff_android');
  else
    raise exception 'device_unauthorized' using errcode = '42501';
  end if;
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
  origin_on := chosen_class in ('admin_android', 'staff_android');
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
        )$old$;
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
          or (
            devices.device_class = 'staff_android'
            and event_type in (
              'stock_receipt', 'stock_damage', 'stock_spoilage',
              'stock_opening', 'stock_count_adjustment',
              'attendance_clock_in', 'attendance_clock_out',
              'attendance_break_start', 'attendance_break_end'
            )
          )
        )$new$;
  attendance_old text := $old$  if event_type in ('attendance_clock_in', 'attendance_clock_out', 'attendance_break_start', 'attendance_break_end')
     and not exists (
       select 1 from public.kiosk_devices devices
       where devices.id = p_device
         and devices.device_class = 'windows_kiosk'
     ) then
    raise exception 'origin_disabled' using errcode = 'P0001';
  end if;$old$;
  attendance_new text := $new$  if event_type in ('attendance_clock_in', 'attendance_clock_out', 'attendance_break_start', 'attendance_break_end')
     and not exists (
       select 1 from public.kiosk_devices devices
       where devices.id = p_device
         and devices.device_class in ('windows_kiosk', 'staff_android')
     ) then
    raise exception 'origin_disabled' using errcode = 'P0001';
  end if;
  if exists (
    select 1 from public.kiosk_devices devices
    where devices.id = p_device
      and devices.device_class = 'staff_android'
  ) then
    if actor.id is distinct from (
      select devices.bound_profile_id from public.kiosk_devices devices where devices.id = p_device
    ) then
      raise exception 'actor_mismatch' using errcode = 'P0001';
    end if;
    if event_type = 'stock_count_adjustment'
       and nullif(payload->>'decision', '') is not null then
      raise exception 'forbidden_event' using errcode = 'P0001';
    end if;
  end if;$new$;
begin
  select pg_get_functiondef('app_private.apply_event(jsonb,uuid)'::regprocedure) into source;
  if position(origin_old in source) = 0 then
    raise exception 'item7 apply_event origin source did not match';
  end if;
  if position(attendance_old in source) = 0 then
    raise exception 'item7 apply_event attendance source did not match';
  end if;
  source := replace(source, origin_old, origin_new);
  source := replace(source, attendance_old, attendance_new);
  execute source;
end;
$$;

create or replace function public.sync_staff_android_dataset()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  device public.kiosk_devices;
  employee uuid;
begin
  device := app_private.require_android_device('staff_android');
  select employees.id into employee
  from public.employees employees
  where employees.profile_id = device.bound_profile_id;
  return jsonb_build_object(
    'device_id', device.id,
    'generation', device.generation,
    'last_applied_seq', device.last_applied_seq,
    'dataset', 'staff_android',
    'bound_profile_id', device.bound_profile_id,
    'origin_enabled', device.origin_enabled,
    'server_time', pg_catalog.now(),
    'products', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', products.id,
        'name', products.name,
        'sku', products.sku,
        'status', products.status,
        'selling_price_centavos', products.selling_price_centavos,
        'barcode', products.barcode,
        'base_unit', products.base_unit,
        'track_stock', products.track_stock,
        'quantity', balances.quantity,
        'has_baseline', coalesce(balances.has_baseline, false),
        'inventory_revision', coalesce(balances.inventory_revision, 0),
        'stock_words', case
          when balances.quantity is null then 'Not counted'
          when balances.quantity = 0 then 'In stock: 0'
          else 'In stock: ' || balances.quantity::text
        end
      ) order by products.name, products.id)
      from public.products products
      left join public.stock_balances balances on balances.product_id = products.id
      where products.status = 'active'
    ), '[]'::jsonb),
    'employee', (
      select jsonb_build_object(
        'employee_id', employees.id,
        'profile_id', profiles.id,
        'display_name', profiles.display_name,
        'role', profiles.role
      )
      from public.employees employees
      join public.profiles profiles on profiles.id = employees.profile_id
      where profiles.id = device.bound_profile_id
    ),
    'attendance', jsonb_build_object(
      'shifts', coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', shifts.id, 'clock_in', shifts.clock_in_at, 'clock_out', shifts.clock_out_at
        ) order by shifts.clock_in_at)
        from public.attendance_shifts shifts
        where shifts.employee_id = employee
      ), '[]'::jsonb),
      'breaks', coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', breaks.id, 'shift_id', breaks.shift_id,
          'started_at', breaks.started_at, 'ended_at', breaks.ended_at
        ) order by breaks.started_at)
        from public.attendance_breaks breaks
        join public.attendance_shifts shifts on shifts.id = breaks.shift_id
        where shifts.employee_id = employee
      ), '[]'::jsonb),
      'events', coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', events.id, 'shift_id', events.shift_id, 'event_type', events.event_type, 'occurred_at', events.occurred_at
        ) order by events.occurred_at)
        from public.attendance_events events
        where events.employee_id = employee
      ), '[]'::jsonb)
    ),
    'counts', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', submissions.id,
        'product_id', submissions.product_id,
        'counted', submissions.counted,
        'status', submissions.status,
        'created_at', submissions.created_at
      ))
      from public.count_submissions submissions
      where submissions.submitter_profile_id = device.bound_profile_id
    ), '[]'::jsonb)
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
  allowed text[];
begin
  if jsonb_typeof(p_events) <> 'array' then
    raise exception 'invalid_batch' using errcode = 'P0001';
  end if;
  device := app_private.require_android_origin();
  if device.device_class = 'staff_android' then
    allowed := array[
      'stock_receipt', 'stock_damage', 'stock_spoilage',
      'stock_opening', 'stock_count_adjustment',
      'attendance_clock_in', 'attendance_clock_out',
      'attendance_break_start', 'attendance_break_end'
    ];
  else
    allowed := array[
      'stock_receipt', 'stock_production', 'stock_damage', 'stock_spoilage',
      'stock_supplier_return', 'stock_manual_removal', 'stock_opening',
      'stock_count_adjustment', 'stock_reversal',
      'price_change', 'cost_change', 'draft_upsert', 'product_upsert'
    ];
  end if;
  for ev in select value from jsonb_array_elements(p_events) loop
    if stop then
      results := results || jsonb_build_array(jsonb_build_object('event_id', ev->>'event_id', 'status', 'not_attempted'));
      continue;
    end if;
    event_type := ev->>'type';
    if event_type is null or not (event_type = any (allowed)) then
      results := results || jsonb_build_array(jsonb_build_object('event_id', ev->>'event_id', 'status', 'rejected', 'reason', 'forbidden_event'));
      stop := true;
      continue;
    end if;
    if device.device_class = 'staff_android'
       and event_type = 'stock_count_adjustment'
       and nullif(ev->'payload'->>'decision', '') is not null then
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

create or replace function public.android_person_session_status()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  actor public.profiles;
begin
  if auth.uid() is null or not app_private.session_is_current() then
    return jsonb_build_object('ok', false, 'error', 'session_stale');
  end if;
  select * into actor from public.profiles where auth_user_id = auth.uid();
  if actor.id is null or actor.disabled_at is not null or actor.role not in ('admin', 'staff') then
    return jsonb_build_object('ok', false, 'error', 'unauthorized');
  end if;
  return jsonb_build_object(
    'ok', true,
    'profile_id', actor.id,
    'role', actor.role,
    'display_name', actor.display_name,
    'credential_epoch', actor.credential_epoch
  );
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
  if device.device_class is distinct from 'admin_android' then
    raise exception 'device_unauthorized' using errcode = '42501';
  end if;
  return app_private.require_android_origin();
end;
$$;

revoke all on function app_private.require_android_origin() from public, anon, authenticated;
revoke all on function app_private.require_declaring_device() from public, anon, authenticated;
revoke all on function public.sync_staff_android_dataset() from public, anon;
revoke all on function public.sync_android_push(jsonb) from public, anon;
revoke all on function public.android_person_session_status() from public, anon;
grant execute on function public.sync_staff_android_dataset() to authenticated;
grant execute on function public.sync_android_push(jsonb) to authenticated;
grant execute on function public.android_person_session_status() to authenticated;
