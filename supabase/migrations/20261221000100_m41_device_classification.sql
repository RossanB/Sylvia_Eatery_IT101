-- M4.1 device classification and fail-closed authorization gates.
-- Existing accepted migrations stay unchanged. schema_version remains 1.

alter table public.kiosk_devices
  add column device_class text not null default 'unclassified',
  add column activation_state text not null default 'pending',
  add column origin_enabled boolean not null default false;

do $$
begin
  if exists (
    select 1
    from public.kiosk_devices devices
    where devices.auth_user_id is null
       or not exists (
         select 1 from auth.users users where users.id = devices.auth_user_id
       )
  ) then
    raise exception 'm4_1_migration_ambiguous_device_identity';
  end if;
end;
$$;

-- Every pre-M4.1 row is a bound kiosk identity. The table, provisioning path,
-- and fixtures have never stored another device class. Revoked rows keep
-- revoked_at and lose operational activation.
update public.kiosk_devices
set device_class = 'windows_kiosk',
    activation_state = case when revoked_at is null then 'active' else 'disabled' end,
    origin_enabled = (revoked_at is null);

alter table public.kiosk_devices
  add constraint kiosk_devices_class_allowed check (
    device_class in ('unclassified', 'windows_kiosk', 'admin_android', 'staff_android')
  ),
  add constraint kiosk_devices_activation_allowed check (
    activation_state in ('pending', 'active', 'disabled')
  ),
  add constraint kiosk_devices_origin_requires_active_kiosk check (
    not origin_enabled
    or (device_class = 'windows_kiosk' and activation_state = 'active')
  );

create index kiosk_devices_active_class_idx
  on public.kiosk_devices (device_class)
  where revoked_at is null;

-- SECURITY INVOKER keeps current_user as the role that caused the write.
-- A SECURITY DEFINER trigger would run as the function owner and would not
-- see authenticated or anon. This trigger refuses direct client writes to
-- protected device attributes. It does not authorize administrative RPCs.
-- Trusted SECURITY DEFINER functions such as admin_revoke_device and
-- sync_push update kiosk_devices as their owner, so those legitimate writes
-- still succeed after their own authorization checks.
create or replace function app_private.guard_kiosk_device_privileges()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if current_user in ('authenticated', 'anon', 'authenticator') then
    if tg_op = 'INSERT' then
      raise exception 'device_privilege_locked' using errcode = '42501';
    end if;
    if new.device_class is distinct from old.device_class
       or new.activation_state is distinct from old.activation_state
       or new.origin_enabled is distinct from old.origin_enabled
       or new.auth_user_id is distinct from old.auth_user_id
       or new.revoked_at is distinct from old.revoked_at then
      raise exception 'device_privilege_locked' using errcode = '42501';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists kiosk_devices_privilege_guard on public.kiosk_devices;
create trigger kiosk_devices_privilege_guard
before insert or update on public.kiosk_devices
for each row execute function app_private.guard_kiosk_device_privileges();

revoke all on function app_private.guard_kiosk_device_privileges() from public, anon, authenticated;

create or replace function app_private.is_active_device()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.kiosk_devices
    where auth_user_id = auth.uid()
      and revoked_at is null
      and device_class = 'windows_kiosk'
      and activation_state = 'active'
  );
$$;

create or replace function app_private.require_device()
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
  if device.id is null
     or device.revoked_at is not null
     or device.device_class is distinct from 'windows_kiosk'
     or device.activation_state is distinct from 'active' then
    raise exception 'device_unauthorized' using errcode = '42501';
  end if;
  return device;
end;
$$;

create or replace function public.admin_revoke_device(p_device_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_generation integer;
begin
  perform app_private.require_active_admin();
  update public.kiosk_devices
  set revoked_at = coalesce(revoked_at, pg_catalog.now()),
      activation_state = 'disabled',
      origin_enabled = false
  where id = p_device_id
  returning generation into current_generation;
  if current_generation is null then
    return jsonb_build_object('ok', false, 'error', 'missing_device');
  end if;
  perform app_private.enqueue_command(
    'device_revoked',
    jsonb_build_object('device_id', p_device_id, 'generation', current_generation),
    null
  );
  return jsonb_build_object('ok', true);
end;
$$;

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
      and device.device_class = 'windows_kiosk'
      and device.activation_state = 'active'
      and compat.id = 1
  ), jsonb_build_object('error', 'device_unauthorized'));
$$;

do $$
declare
  source text;
  actor_old text := $old$  actor := app_private.require_actor((p_event->>'actor_profile_id')::uuid, event_type);$old$;
  actor_new text := $new$  actor := app_private.require_actor((p_event->>'actor_profile_id')::uuid, event_type);
  if event_type in (
       'stock_receipt', 'stock_production', 'stock_damage', 'stock_spoilage',
       'stock_supplier_return', 'stock_manual_removal', 'stock_opening',
       'stock_count_adjustment', 'stock_reversal',
       'attendance_clock_in', 'attendance_clock_out', 'attendance_break_start', 'attendance_break_end'
     ) then
    if not exists (
      select 1 from public.kiosk_devices devices
      where devices.id = p_device
        and devices.device_class = 'windows_kiosk'
        and devices.activation_state = 'active'
        and devices.revoked_at is null
        and devices.origin_enabled
    ) then
      raise exception 'origin_disabled' using errcode = 'P0001';
    end if;
  end if;
  if event_type in ('attendance_clock_in', 'attendance_clock_out', 'attendance_break_start', 'attendance_break_end')
     and not exists (
       select 1 from public.kiosk_devices devices
       where devices.id = p_device
         and devices.device_class = 'windows_kiosk'
     ) then
    raise exception 'origin_disabled' using errcode = 'P0001';
  end if;$new$;
begin
  select pg_get_functiondef('app_private.apply_event(jsonb,uuid)'::regprocedure) into source;
  if position(actor_old in source) = 0 then
    raise exception 'm4_1 apply_event source did not match';
  end if;
  execute replace(source, actor_old, actor_new);
end;
$$;

revoke all on function public.sync_snapshot() from public, anon;
grant execute on function public.sync_snapshot() to authenticated;
revoke all on function public.admin_revoke_device(uuid) from public, anon;
grant execute on function public.admin_revoke_device(uuid) to authenticated;
revoke all on function app_private.require_device() from public, anon, authenticated;
revoke all on function app_private.is_active_device() from public;
grant execute on function app_private.is_active_device() to anon, authenticated;
