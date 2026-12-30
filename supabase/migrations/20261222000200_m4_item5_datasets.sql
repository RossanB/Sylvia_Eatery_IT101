-- M4 Item 5 role-filtered datasets and Android pull.
-- Windows sync_snapshot, sync_pull, and sync_ack stay kiosk-only.
-- Android origin, push, and declaration stay refused. schema_version remains 1.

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
  select * into device
  from public.kiosk_devices
  where auth_user_id = auth.uid()
  for update;
  if device.id is null
     or device.revoked_at is not null
     or device.activation_state is distinct from 'active'
     or device.device_class is distinct from p_class
     or device.origin_enabled
     or device.bound_profile_id is null then
    raise exception 'device_unauthorized' using errcode = '42501';
  end if;
  select * into bound
  from public.profiles
  where id = device.bound_profile_id;
  if bound.id is null
     or bound.disabled_at is not null
     or (p_class = 'admin_android' and bound.role is distinct from 'admin')
     or (p_class = 'staff_android' and bound.role is distinct from 'staff') then
    raise exception 'device_unauthorized' using errcode = '42501';
  end if;
  return device;
end;
$$;

create or replace function app_private.require_any_android_device()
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
    return app_private.require_android_device('admin_android');
  end if;
  if device.device_class = 'staff_android' then
    return app_private.require_android_device('staff_android');
  end if;
  raise exception 'device_unauthorized' using errcode = '42501';
end;
$$;

create or replace function app_private.android_command_eligible(
  p_device public.kiosk_devices,
  p_command public.sync_commands
)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  employee uuid;
begin
  if p_device.id is null
     or p_device.revoked_at is not null
     or p_device.activation_state is distinct from 'active'
     or p_device.bound_profile_id is null then
    return false;
  end if;
  if p_command.audience_device_id is not null
     and p_command.audience_device_id is distinct from p_device.id then
    return false;
  end if;
  if p_command.command_type = 'device_revoked' then
    return (p_command.payload ->> 'device_id') = p_device.id::text;
  end if;
  if p_device.device_class = 'admin_android' then
    return true;
  end if;
  if p_device.device_class is distinct from 'staff_android' then
    return false;
  end if;
  if p_command.command_type in ('employee_upsert', 'credential_epoch_changed') then
    return (p_command.payload ->> 'profile_id') = p_device.bound_profile_id::text;
  end if;
  if p_command.command_type = 'attendance_correction' then
    select employees.id into employee
    from public.employees employees
    where employees.profile_id = p_device.bound_profile_id;
    return (p_command.payload ->> 'employee_id') = employee::text;
  end if;
  if p_command.command_type = 'count_decision' then
    return exists (
      select 1 from public.count_submissions submissions
      where submissions.id::text = p_command.payload ->> 'submission_id'
        and submissions.submitter_profile_id = p_device.bound_profile_id
    );
  end if;
  return false;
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
    'dataset', 'admin_android',
    'bound_profile_id', device.bound_profile_id,
    'origin_enabled', false,
    'server_time', pg_catalog.now(),
    'products', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', products.id, 'sku', products.sku, 'name', products.name, 'status', products.status,
        'base_unit', products.base_unit, 'selling_price_centavos', products.selling_price_centavos,
        'barcode', products.barcode, 'record_version', products.record_version,
        'review_note', products.review_note, 'source_label', products.source_label
      ) order by products.name, products.id)
      from public.products products
    ), '[]'::jsonb),
    'balances', coalesce((
      select jsonb_agg(jsonb_build_object(
        'product_id', balances.product_id, 'quantity', balances.quantity,
        'has_baseline', balances.has_baseline, 'inventory_revision', balances.inventory_revision
      ))
      from public.stock_balances balances
    ), '[]'::jsonb),
    'costs', coalesce((
      select jsonb_agg(jsonb_build_object(
        'product_id', costs.product_id, 'cost_centavos', costs.cost_centavos
      ))
      from public.product_costs costs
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
    'shifts', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', shifts.id, 'employee_id', shifts.employee_id,
        'clock_in', shifts.clock_in_at, 'clock_out', shifts.clock_out_at
      ))
      from public.attendance_shifts shifts
    ), '[]'::jsonb),
    'imports', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', jobs.id, 'status', jobs.status, 'source_name', jobs.source_name
      ))
      from public.import_jobs jobs
    ), '[]'::jsonb),
    'adjustments', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', requests.id, 'product_id', requests.product_id,
        'quantity_delta', requests.quantity_delta, 'status', requests.status
      ))
      from public.adjustment_requests requests
    ), '[]'::jsonb),
    'conflicts', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', conflicts.id, 'device_id', conflicts.device_id, 'status', conflicts.status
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
    ), '[]'::jsonb),
    'restock', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', lines.id, 'product_id', lines.product_id, 'purchased', lines.purchased
      ))
      from public.restock_lines lines
    ), '[]'::jsonb),
    'closing', coalesce((
      select jsonb_agg(jsonb_build_object(
        'business_date', days.business_date, 'day_status', days.day_status, 'sync_status', days.sync_status
      ))
      from public.closing_days days
    ), '[]'::jsonb)
  );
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
    'dataset', 'staff_android',
    'bound_profile_id', device.bound_profile_id,
    'origin_enabled', false,
    'server_time', pg_catalog.now(),
    'products', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', products.id,
        'name', products.name,
        'sku', products.sku,
        'selling_price_centavos', products.selling_price_centavos,
        'barcode', products.barcode,
        'base_unit', products.base_unit,
        'photo_path', products.photo_path,
        'quantity', balances.quantity,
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
        ))
        from public.attendance_shifts shifts
        where shifts.employee_id = employee
      ), '[]'::jsonb),
      'breaks', coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', breaks.id, 'shift_id', breaks.shift_id,
          'started_at', breaks.started_at, 'ended_at', breaks.ended_at
        ))
        from public.attendance_breaks breaks
        join public.attendance_shifts shifts on shifts.id = breaks.shift_id
        where shifts.employee_id = employee
      ), '[]'::jsonb),
      'events', coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', events.id, 'event_type', events.event_type, 'occurred_at', events.occurred_at
        ))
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

create or replace function public.sync_android_pull(p_cursor bigint)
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
  device := app_private.require_any_android_device();
  select * into compat from public.app_compatibility where id = 1;
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', queued.id,
    'cursor', queued.cursor,
    'command_type', queued.command_type,
    'payload', case
      when app_private.android_command_eligible(device, queued) then queued.payload
      else '{}'::jsonb
    end,
    'base_version', case
      when app_private.android_command_eligible(device, queued) then queued.base_version
      else null
    end,
    'payload_version', queued.payload_version,
    'created_at', queued.created_at,
    'audience_device_id', queued.audience_device_id,
    'eligible', app_private.android_command_eligible(device, queued)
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
    'server_time', pg_catalog.now()
  );
end;
$$;

create or replace function public.sync_android_ack(p_command_ids uuid[])
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  device public.kiosk_devices;
  command_id uuid;
  command_row public.sync_commands;
  inserted integer := 0;
  wrote integer;
begin
  device := app_private.require_any_android_device();
  foreach command_id in array coalesce(p_command_ids, array[]::uuid[]) loop
    select * into command_row
    from public.sync_commands commands
    where commands.id = command_id;
    if command_row.id is null
       or not app_private.android_command_eligible(device, command_row) then
      raise exception 'command_ineligible' using errcode = '42501';
    end if;
    insert into public.sync_command_receipts (device_id, command_id)
    values (device.id, command_id)
    on conflict do nothing;
    get diagnostics wrote = row_count;
    inserted := inserted + wrote;
  end loop;
  return jsonb_build_object('ok', true, 'acked', inserted);
end;
$$;

drop policy if exists movements_read on public.stock_movements;
create policy movements_read on public.stock_movements for select to authenticated
  using (app_private.is_active_admin());

drop policy if exists suppliers_read on public.suppliers;
create policy suppliers_read on public.suppliers for select to authenticated
  using (app_private.is_active_admin());

drop policy if exists aliases_read on public.product_aliases;
create policy aliases_read on public.product_aliases for select to authenticated
  using (app_private.is_active_admin());

drop policy if exists units_read on public.product_units;
create policy units_read on public.product_units for select to authenticated
  using (app_private.is_active_admin());

drop policy if exists attendance_audit_read on public.attendance_audit;
create policy attendance_audit_read on public.attendance_audit for select to authenticated
  using (app_private.is_active_admin());

drop policy if exists counts_read on public.count_submissions;
create policy counts_read on public.count_submissions for select to authenticated
  using (
    app_private.is_active_admin()
    or (
      app_private.is_active_staff()
      and submitter_profile_id in (
        select profiles.id from public.profiles profiles
        where profiles.auth_user_id = auth.uid() and profiles.disabled_at is null
      )
    )
  );

revoke all on function app_private.require_android_device(text) from public, anon, authenticated;
revoke all on function app_private.require_any_android_device() from public, anon, authenticated;
revoke all on function app_private.android_command_eligible(public.kiosk_devices, public.sync_commands) from public, anon, authenticated;
revoke all on function public.sync_admin_android_dataset() from public, anon;
revoke all on function public.sync_staff_android_dataset() from public, anon;
revoke all on function public.sync_android_pull(bigint) from public, anon;
revoke all on function public.sync_android_ack(uuid[]) from public, anon;
grant execute on function public.sync_admin_android_dataset() to authenticated;
grant execute on function public.sync_staff_android_dataset() to authenticated;
grant execute on function public.sync_android_pull(bigint) to authenticated;
grant execute on function public.sync_android_ack(uuid[]) to authenticated;
