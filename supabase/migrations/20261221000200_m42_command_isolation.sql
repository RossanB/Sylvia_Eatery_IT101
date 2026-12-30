-- M4.2 command and acknowledgement isolation.
-- The global cursor stays. Pull still returns every command after the cursor
-- so a kiosk cannot skip a hole. Acknowledgement is limited to commands the
-- caller was eligible to receive. schema_version remains 1.

alter table public.sync_commands
  add column audience_device_id uuid references public.kiosk_devices (id) on delete restrict;

create index sync_commands_audience_idx
  on public.sync_commands (audience_device_id)
  where audience_device_id is not null;

create or replace function app_private.command_ack_eligible(
  p_device public.kiosk_devices,
  p_command public.sync_commands
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select p_device.id is not null
     and p_device.revoked_at is null
     and p_device.device_class = 'windows_kiosk'
     and p_device.activation_state = 'active'
     and (
       p_command.audience_device_id is null
       or p_command.audience_device_id = p_device.id
     );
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
  -- Keep the contiguous global stream. Filtering here would create cursor holes.
  -- A later kiosk ignores a command that names another device and still advances.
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

create or replace function public.sync_ack(p_command_ids uuid[])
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
  device := app_private.require_device();
  foreach command_id in array coalesce(p_command_ids, array[]::uuid[]) loop
    select * into command_row
    from public.sync_commands commands
    where commands.id = command_id;
    if command_row.id is null
       or not app_private.command_ack_eligible(device, command_row) then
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

revoke all on function app_private.command_ack_eligible(public.kiosk_devices, public.sync_commands) from public, anon, authenticated;
revoke all on function public.sync_pull(bigint) from public, anon;
revoke all on function public.sync_ack(uuid[]) from public, anon;
grant execute on function public.sync_pull(bigint) to authenticated;
grant execute on function public.sync_ack(uuid[]) to authenticated;
