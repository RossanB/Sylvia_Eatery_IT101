-- Push acknowledgments name the device, generation, sequence, canonical hash,
-- and business outcome. The kiosk marks an event synced only when all of them match.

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
  results jsonb := '[]'::jsonb;
  stop boolean := false;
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
    begin
      perform app_private.apply_event(ev, device.id);
      delete from public.sync_rejections rejected
      where rejected.device_id = device.id and rejected.generation = incoming_generation and rejected.device_seq = seq;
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

revoke all on function public.sync_push(jsonb) from public, anon;
grant execute on function public.sync_push(jsonb) to authenticated;
