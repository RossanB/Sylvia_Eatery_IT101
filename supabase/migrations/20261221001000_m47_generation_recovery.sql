-- M4.7 generation recovery and live restore fencing.
-- Issuance is audited and idempotent. A mismatched database cannot adopt a
-- newly issued generation merely by reconnecting. schema_version remains 1.

create table public.generation_recoveries (
  operation_id uuid primary key,
  device_id uuid not null references public.kiosk_devices (id) on delete restrict,
  expected_generation integer not null check (expected_generation >= 1),
  issued_generation integer not null check (issued_generation >= 2),
  database_id uuid,
  actor_profile_id uuid not null references public.profiles (id),
  reason text not null,
  quarantine_ack boolean not null default false,
  created_at timestamptz not null default pg_catalog.now(),
  check (issued_generation = expected_generation + 1)
);

create index generation_recoveries_device_idx
  on public.generation_recoveries (device_id, issued_generation);

alter table public.generation_recoveries enable row level security;
alter table public.generation_recoveries force row level security;
revoke all on table public.generation_recoveries from public, anon, authenticated;
grant all on table public.generation_recoveries to service_role;

create or replace function public.admin_issue_generation(
  p_device_id uuid,
  p_expected_generation integer,
  p_reason text,
  p_operation_id uuid,
  p_quarantine_ack boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor public.profiles;
  device public.kiosk_devices;
  existing public.generation_recoveries;
  open_rejections integer;
  open_conflicts integer;
begin
  actor := app_private.require_active_admin();
  if p_device_id is null or p_expected_generation is null or p_operation_id is null then
    return jsonb_build_object('ok', false, 'error', 'invalid_recovery');
  end if;
  if p_reason is null or length(btrim(p_reason)) = 0 then
    return jsonb_build_object('ok', false, 'error', 'reason_required');
  end if;
  select * into existing
  from public.generation_recoveries
  where operation_id = p_operation_id;
  if existing.operation_id is not null then
    if existing.device_id is distinct from p_device_id
       or existing.expected_generation is distinct from p_expected_generation
       or existing.reason is distinct from btrim(p_reason)
       or existing.quarantine_ack is distinct from coalesce(p_quarantine_ack, false) then
      return jsonb_build_object('ok', false, 'error', 'recovery_conflict');
    end if;
    return jsonb_build_object(
      'ok', true,
      'generation', existing.issued_generation,
      'operation_id', existing.operation_id,
      'duplicate', true
    );
  end if;
  select * into device
  from public.kiosk_devices
  where id = p_device_id
  for update;
  if device.id is null then
    return jsonb_build_object('ok', false, 'error', 'missing_device');
  end if;
  if device.generation is distinct from p_expected_generation then
    return jsonb_build_object('ok', false, 'error', 'stale_generation', 'generation', device.generation);
  end if;
  select count(*)::integer into open_rejections
  from public.sync_rejections rejected
  where rejected.device_id = device.id
    and rejected.generation = device.generation;
  select count(*)::integer into open_conflicts
  from public.stock_conflicts conflicts
  where conflicts.device_id = device.id
    and conflicts.status = 'open';
  if (open_rejections > 0 or open_conflicts > 0) and not coalesce(p_quarantine_ack, false) then
    return jsonb_build_object('ok', false, 'error', 'quarantine_required');
  end if;
  insert into public.generation_recoveries (
    operation_id, device_id, expected_generation, issued_generation, database_id,
    actor_profile_id, reason, quarantine_ack
  ) values (
    p_operation_id, device.id, device.generation, device.generation + 1, device.database_id,
    actor.id, btrim(p_reason), coalesce(p_quarantine_ack, false)
  );
  update public.kiosk_devices
  set generation = device.generation + 1,
      last_applied_seq = 0
  where id = device.id;
  delete from public.device_declarations
  where device_id = device.id
    and generation = device.generation;
  return jsonb_build_object(
    'ok', true,
    'generation', device.generation + 1,
    'operation_id', p_operation_id,
    'duplicate', false
  );
end;
$$;

create or replace function public.sync_report(p_report jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  device public.kiosk_devices;
  compat public.app_compatibility;
  item jsonb;
  local_generation integer := (p_report->>'generation')::integer;
  local_applied bigint := coalesce((p_report->>'last_applied_seq')::bigint, 0);
  reported_database uuid := nullif(p_report->>'database_id', '')::uuid;
  recovery public.generation_recoveries;
  already jsonb := '[]'::jsonb;
  voided jsonb := '[]'::jsonb;
  expected bigint;
  high_water integer;
begin
  device := app_private.require_device();
  select * into compat from public.app_compatibility where id = 1;
  select coalesce(max(substring(consumed.sku from 5)::integer), 0) into high_water
  from public.sku_consumptions consumed
  where consumed.device_id = device.id;
  if (p_report->>'schema_version')::integer is distinct from compat.schema_version then
    return jsonb_build_object('status', 'incompatible', 'reason', 'schema_version', 'generation', device.generation);
  end if;
  if local_generation is distinct from device.generation then
    select * into recovery
    from public.generation_recoveries
    where device_id = device.id
      and issued_generation = device.generation
      and expected_generation = local_generation
    order by created_at desc
    limit 1;
    if recovery.operation_id is not null
       and reported_database is not null
       and device.database_id is not null
       and reported_database = device.database_id
       and (recovery.database_id is null or recovery.database_id = reported_database) then
      return jsonb_build_object(
        'status', 'recover',
        'reason', 'generation_recovery',
        'generation', device.generation,
        'last_applied_seq', device.last_applied_seq,
        'recovery_operation_id', recovery.operation_id,
        'sku_high_water', high_water
      );
    end if;
    if device.database_id is not null
       and reported_database is not null
       and reported_database is distinct from device.database_id then
      return jsonb_build_object(
        'status', 'hold',
        'reason', 'uncertain_restore',
        'generation', device.generation,
        'last_applied_seq', device.last_applied_seq,
        'sku_high_water', high_water
      );
    end if;
    return jsonb_build_object('status', 'hold', 'reason', 'stale_generation', 'generation', device.generation, 'last_applied_seq', device.last_applied_seq, 'sku_high_water', high_water);
  end if;
  if device.database_id is not null
     and reported_database is not null
     and reported_database is distinct from device.database_id then
    return jsonb_build_object('status', 'hold', 'reason', 'uncertain_restore', 'generation', device.generation, 'last_applied_seq', device.last_applied_seq, 'sku_high_water', high_water);
  end if;
  if local_applied > device.last_applied_seq then
    return jsonb_build_object('status', 'hold', 'reason', 'missing_history', 'generation', device.generation, 'last_applied_seq', device.last_applied_seq, 'sku_high_water', high_water);
  end if;
  expected := local_applied;
  for item in select value from jsonb_array_elements(coalesce(p_report->'pending', '[]'::jsonb)) order by (value->>'device_seq')::bigint loop
    expected := expected + 1;
    if (item->>'device_seq')::bigint is distinct from expected then
      return jsonb_build_object('status', 'hold', 'reason', 'missing_history', 'generation', device.generation, 'last_applied_seq', device.last_applied_seq, 'sku_high_water', high_water);
    end if;
    if expected > device.last_applied_seq then
      continue;
    end if;
    if exists (
      select 1 from public.sequence_voids voids
      where voids.device_id = device.id and voids.generation = device.generation
        and voids.device_seq = expected and voids.rejected_event_id = (item->>'event_id')::uuid
        and voids.payload_hash = item->>'payload_hash'
    ) then
      voided := voided || jsonb_build_array(item->>'event_id');
    elsif exists (
      select 1 from public.sequence_voids voids
      where voids.device_id = device.id and voids.generation = device.generation and voids.device_seq = expected
    ) then
      return jsonb_build_object('status', 'hold', 'reason', 'payload_conflict', 'generation', device.generation, 'last_applied_seq', device.last_applied_seq, 'sku_high_water', high_water);
    elsif exists (
      select 1 from public.applied_events applied
      where applied.device_id = device.id and applied.generation = device.generation
        and applied.device_seq = expected and applied.event_id = (item->>'event_id')::uuid
        and applied.payload_hash = item->>'payload_hash' and applied.result = 'applied'
    ) then
      already := already || jsonb_build_array(item->>'event_id');
    elsif exists (
      select 1 from public.applied_events applied
      where applied.device_id = device.id and applied.generation = device.generation
        and applied.device_seq = expected and applied.event_id = (item->>'event_id')::uuid
    ) then
      return jsonb_build_object('status', 'hold', 'reason', 'payload_conflict', 'generation', device.generation, 'last_applied_seq', device.last_applied_seq, 'sku_high_water', high_water);
    elsif exists (
      select 1 from public.applied_events applied
      where applied.device_id = device.id and applied.generation = device.generation and applied.device_seq = expected
    ) then
      return jsonb_build_object('status', 'hold', 'reason', 'sequence_conflict', 'generation', device.generation, 'last_applied_seq', device.last_applied_seq, 'sku_high_water', high_water);
    else
      return jsonb_build_object('status', 'hold', 'reason', 'missing_history', 'generation', device.generation, 'last_applied_seq', device.last_applied_seq, 'sku_high_water', high_water);
    end if;
  end loop;
  if expected < device.last_applied_seq then
    return jsonb_build_object('status', 'hold', 'reason', 'missing_history', 'generation', device.generation, 'last_applied_seq', device.last_applied_seq, 'sku_high_water', high_water);
  end if;
  if device.database_id is null and reported_database is not null then
    update public.kiosk_devices devices set database_id = reported_database where devices.id = device.id;
  end if;
  return jsonb_build_object(
    'status', 'healthy', 'generation', device.generation, 'last_applied_seq', device.last_applied_seq,
    'sku_high_water', high_water, 'already_applied', already, 'voided', voided, 'server_time', pg_catalog.now()
  );
end;
$$;

revoke all on function public.admin_issue_generation(uuid, integer, text, uuid, boolean) from public, anon;
revoke all on function public.sync_report(jsonb) from public, anon;
grant execute on function public.admin_issue_generation(uuid, integer, text, uuid, boolean) to authenticated;
grant execute on function public.sync_report(jsonb) to authenticated;
