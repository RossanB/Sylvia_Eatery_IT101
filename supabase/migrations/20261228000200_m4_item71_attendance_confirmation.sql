-- Item 7.1 attendance confirmation and authorized staff categories.
-- Historical migrations stay unchanged. Confirmation is additive.
-- Original attendance events remain. A later correction invalidates an obsolete confirmation.

create table public.attendance_confirmations (
  id uuid primary key default gen_random_uuid(),
  shift_id uuid not null references public.attendance_shifts (id),
  employee_id uuid not null references public.employees (id),
  shift_record_version bigint not null check (shift_record_version >= 1),
  clock_in_at timestamptz not null,
  clock_out_at timestamptz not null,
  confirmed_by uuid not null references public.profiles (id),
  confirmed_at timestamptz not null default pg_catalog.now(),
  invalidated_at timestamptz,
  invalidation_reason text,
  check (clock_out_at >= clock_in_at)
);

create unique index attendance_one_active_confirmation
  on public.attendance_confirmations (shift_id)
  where invalidated_at is null;

create index attendance_confirmations_employee
  on public.attendance_confirmations (employee_id, confirmed_at desc);

alter table public.attendance_confirmations enable row level security;
alter table public.attendance_confirmations force row level security;
revoke all on table public.attendance_confirmations from public, anon, authenticated;
grant all on table public.attendance_confirmations to service_role;
grant select on table public.attendance_confirmations to authenticated;

create policy attendance_confirmations_read on public.attendance_confirmations
  for select to authenticated
  using (
    app_private.is_active_admin()
    or exists (
      select 1
      from public.employees employees
      join public.profiles profiles on profiles.id = employees.profile_id
      where employees.id = employee_id
        and profiles.auth_user_id = auth.uid()
        and profiles.disabled_at is null
    )
  );

create or replace function app_private.invalidate_attendance_confirmation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  target uuid;
begin
  if tg_table_name = 'attendance_shifts' then
    if new.clock_in_at is not distinct from old.clock_in_at
       and new.clock_out_at is not distinct from old.clock_out_at
       and new.record_version is not distinct from old.record_version then
      return new;
    end if;
    target := new.id;
  elsif tg_table_name = 'attendance_breaks' then
    target := coalesce(new.shift_id, old.shift_id);
  else
    return coalesce(new, old);
  end if;
  update public.attendance_confirmations
  set invalidated_at = pg_catalog.now(),
      invalidation_reason = 'attendance_changed'
  where shift_id = target
    and invalidated_at is null;
  return coalesce(new, old);
end;
$$;

create trigger attendance_shifts_invalidate_confirmation
after update on public.attendance_shifts
for each row
execute function app_private.invalidate_attendance_confirmation();

create trigger attendance_breaks_invalidate_confirmation
after insert or update or delete on public.attendance_breaks
for each row
execute function app_private.invalidate_attendance_confirmation();

create or replace function public.confirm_attendance_shift(
  p_shift_id uuid,
  p_record_version bigint
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor public.profiles;
  shift public.attendance_shifts;
  actor_employee uuid;
  open_break uuid;
  existing public.attendance_confirmations;
begin
  perform app_private.begin_operation();
  actor := app_private.require_active_admin();
  if p_shift_id is null or p_record_version is null then
    return jsonb_build_object('ok', false, 'error', 'Choose the completed shift to confirm.');
  end if;
  select * into shift
  from public.attendance_shifts
  where id = p_shift_id
  for update;
  if shift.id is null then
    return jsonb_build_object('ok', false, 'error', 'That shift is no longer available.');
  end if;
  select employees.id into actor_employee
  from public.employees employees
  where employees.profile_id = actor.id;
  if actor_employee is not null and actor_employee = shift.employee_id then
    return jsonb_build_object('ok', false, 'error', 'An employee cannot confirm their own attendance.');
  end if;
  if shift.clock_out_at is null then
    return jsonb_build_object('ok', false, 'error', 'An incomplete shift cannot be confirmed.');
  end if;
  select breaks.id into open_break
  from public.attendance_breaks breaks
  where breaks.shift_id = shift.id
    and breaks.ended_at is null
  limit 1;
  if open_break is not null then
    return jsonb_build_object('ok', false, 'error', 'An incomplete shift cannot be confirmed.');
  end if;
  if shift.record_version is distinct from p_record_version then
    return jsonb_build_object('ok', false, 'error', 'This shift changed. Review it again before confirming.');
  end if;
  select * into existing
  from public.attendance_confirmations
  where shift_id = shift.id
    and invalidated_at is null
  for update;
  if existing.id is not null then
    if existing.shift_record_version = shift.record_version
       and existing.clock_in_at = shift.clock_in_at
       and existing.clock_out_at = shift.clock_out_at then
      return jsonb_build_object('ok', true, 'id', existing.id, 'duplicate', true);
    end if;
    return jsonb_build_object('ok', false, 'error', 'This shift changed. Review it again before confirming.');
  end if;
  insert into public.attendance_confirmations (
    shift_id, employee_id, shift_record_version, clock_in_at, clock_out_at, confirmed_by
  ) values (
    shift.id, shift.employee_id, shift.record_version, shift.clock_in_at, shift.clock_out_at, actor.id
  )
  returning * into existing;
  return jsonb_build_object(
    'ok', true,
    'id', existing.id,
    'confirmed_at', existing.confirmed_at,
    'confirmed_by', existing.confirmed_by
  );
end;
$$;

revoke all on function public.confirm_attendance_shift(uuid, bigint) from public, anon;
grant execute on function public.confirm_attendance_shift(uuid, bigint) to authenticated;
revoke all on function app_private.invalidate_attendance_confirmation() from public, anon, authenticated;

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
        'category', categories.name,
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
      left join public.categories categories on categories.id = products.category_id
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
          'id', shifts.id,
          'clock_in', shifts.clock_in_at,
          'clock_out', shifts.clock_out_at,
          'record_version', shifts.record_version,
          'confirmed', confirmations.id is not null,
          'confirmed_at', confirmations.confirmed_at
        ) order by shifts.clock_in_at)
        from public.attendance_shifts shifts
        left join public.attendance_confirmations confirmations
          on confirmations.shift_id = shifts.id
         and confirmations.invalidated_at is null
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
