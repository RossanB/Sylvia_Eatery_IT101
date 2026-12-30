-- M4 Batch 2.1 recovery and closing correctness.
-- Confirmation supersession is persisted when authoritative facts change.
-- A device can read the cloud outcome of its own old-generation events.
-- Historical confirmation rows stay. schema_version remains 1.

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
  where devices.device_class = 'windows_kiosk'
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
    where devices.device_class = 'windows_kiosk'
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

create or replace function app_private.persist_stale_confirmations()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  closed_date date;
  facts jsonb;
begin
  for closed_date in
    select days.business_date
    from public.closing_days days
    where days.day_status = 'closed'
      and exists (
        select 1
        from public.business_sync_confirmations existing
        where existing.business_date = days.business_date
          and existing.superseded_at is null
      )
  loop
    facts := app_private.business_sync_facts(closed_date);
    if coalesce((facts ->> 'business_synced')::boolean, false) is not true then
      update public.business_sync_confirmations
      set superseded_at = pg_catalog.now()
      where business_date = closed_date
        and superseded_at is null;
    end if;
  end loop;
end;
$$;

create or replace function app_private.invalidate_stale_confirmations()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform app_private.persist_stale_confirmations();
  return null;
end;
$$;

drop trigger if exists applied_events_invalidate_confirmations on public.applied_events;
create trigger applied_events_invalidate_confirmations
after insert or update or delete on public.applied_events
for each statement
execute function app_private.invalidate_stale_confirmations();

drop trigger if exists sync_rejections_invalidate_confirmations on public.sync_rejections;
create trigger sync_rejections_invalidate_confirmations
after insert or update or delete on public.sync_rejections
for each statement
execute function app_private.invalidate_stale_confirmations();

drop trigger if exists sequence_voids_invalidate_confirmations on public.sequence_voids;
create trigger sequence_voids_invalidate_confirmations
after insert or update or delete on public.sequence_voids
for each statement
execute function app_private.invalidate_stale_confirmations();

drop trigger if exists stock_conflicts_invalidate_confirmations on public.stock_conflicts;
create trigger stock_conflicts_invalidate_confirmations
after insert or update or delete on public.stock_conflicts
for each statement
execute function app_private.invalidate_stale_confirmations();

drop trigger if exists device_declarations_invalidate_confirmations on public.device_declarations;
create trigger device_declarations_invalidate_confirmations
after insert or update or delete on public.device_declarations
for each statement
execute function app_private.invalidate_stale_confirmations();

drop trigger if exists kiosk_devices_invalidate_confirmations on public.kiosk_devices;
create trigger kiosk_devices_invalidate_confirmations
after insert or update or delete on public.kiosk_devices
for each statement
execute function app_private.invalidate_stale_confirmations();

drop trigger if exists closing_days_invalidate_confirmations on public.closing_days;
create trigger closing_days_invalidate_confirmations
after insert or update or delete on public.closing_days
for each statement
execute function app_private.invalidate_stale_confirmations();

create or replace function public.sync_business_status(p_business_date date default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_date date := coalesce(p_business_date, app_private.manila_today());
  facts jsonb;
  close_row public.closing_days;
  historical jsonb;
  confirmation public.business_sync_confirmations;
  current_confirmation public.business_sync_confirmations;
  history jsonb;
  business_synced boolean;
begin
  perform app_private.require_status_reader();
  facts := app_private.business_sync_facts(target_date);
  business_synced := coalesce((facts ->> 'business_synced')::boolean, false);
  select * into close_row
  from public.closing_days
  where business_date = target_date;
  if not business_synced then
    update public.business_sync_confirmations
    set superseded_at = pg_catalog.now()
    where business_date = target_date
      and superseded_at is null;
  elsif close_row.record_version is not null then
    insert into public.business_sync_confirmations (business_date, close_attempt, facts)
    select target_date, close_row.record_version, jsonb_build_object(
      'confirmed', true,
      'close_uploaded', (facts ->> 'close_uploaded')::boolean,
      'eligible_origin_devices', (facts ->> 'eligible_origin_devices')::integer
    )
    where not exists (
      select 1 from public.business_sync_confirmations existing
      where existing.business_date = target_date
        and existing.close_attempt = close_row.record_version
        and existing.superseded_at is null
    );
  end if;
  select * into current_confirmation
  from public.business_sync_confirmations existing
  where existing.business_date = target_date
    and existing.superseded_at is null
  order by existing.confirmed_at desc
  limit 1;
  select * into confirmation
  from public.business_sync_confirmations existing
  where existing.business_date = target_date
  order by existing.confirmed_at desc, (existing.superseded_at is null) desc, existing.id desc
  limit 1;
  historical := case
    when confirmation.id is null then null
    else jsonb_build_object(
      'confirmed_at', confirmation.confirmed_at,
      'close_attempt', confirmation.close_attempt,
      'superseded', confirmation.superseded_at is not null or not business_synced
    )
  end;
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', existing.id,
    'confirmed_at', existing.confirmed_at,
    'close_attempt', existing.close_attempt,
    'superseded_at', existing.superseded_at
  ) order by existing.confirmed_at), '[]'::jsonb)
  into history
  from public.business_sync_confirmations existing
  where existing.business_date = target_date;
  return facts || jsonb_build_object(
    'historical_confirmation', historical,
    'current_confirmation', case
      when current_confirmation.id is null then null
      else jsonb_build_object(
        'id', current_confirmation.id,
        'confirmed_at', current_confirmation.confirmed_at,
        'close_attempt', current_confirmation.close_attempt
      )
    end,
    'confirmation_superseded', confirmation.id is not null and (confirmation.superseded_at is not null or not business_synced),
    'confirmation_history', history
  );
end;
$$;

create or replace function public.sync_generation_outcomes(p_generation integer, p_events jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  device public.kiosk_devices;
  item jsonb;
  lookup_event_id uuid;
  lookup_device_seq bigint;
  lookup_payload_hash text;
  applied public.applied_events;
  rejected public.sync_rejections;
  voided public.sequence_voids;
  outcome text;
  reason text;
  results jsonb := '[]'::jsonb;
begin
  device := app_private.require_device();
  if p_generation is null or p_generation < 1 or p_generation >= device.generation then
    raise exception 'stale_generation' using errcode = '22023';
  end if;
  if p_events is null or jsonb_typeof(p_events) <> 'array' then
    raise exception 'invalid_events' using errcode = '22023';
  end if;
  for item in select value from jsonb_array_elements(p_events)
  loop
    lookup_event_id := nullif(item ->> 'event_id', '')::uuid;
    lookup_device_seq := nullif(item ->> 'device_seq', '')::bigint;
    lookup_payload_hash := nullif(item ->> 'payload_hash', '');
    outcome := 'missing';
    reason := null;
    if lookup_event_id is null or lookup_device_seq is null or lookup_payload_hash is null then
      outcome := 'conflict';
      reason := 'invalid_event';
    else
      select * into applied
      from public.applied_events existing
      where existing.event_id = lookup_event_id;
      if applied.event_id is not null then
        if applied.device_id is distinct from device.id
           or applied.generation is distinct from p_generation
           or applied.device_seq is distinct from lookup_device_seq
           or applied.payload_hash is distinct from lookup_payload_hash then
          outcome := 'conflict';
          reason := 'payload_conflict';
        else
          outcome := 'applied';
        end if;
      else
        select * into applied
        from public.applied_events existing
        where existing.device_id = device.id
          and existing.generation = p_generation
          and existing.device_seq = lookup_device_seq;
        if applied.event_id is not null then
          outcome := 'conflict';
          reason := 'sequence_conflict';
        else
          select * into voided
          from public.sequence_voids existing
          where existing.device_id = device.id
            and existing.generation = p_generation
            and existing.device_seq = lookup_device_seq;
          if voided.id is not null then
            if voided.rejected_event_id is distinct from lookup_event_id then
              outcome := 'conflict';
              reason := 'sequence_conflict';
            else
              outcome := 'voided';
            end if;
          else
            select * into rejected
            from public.sync_rejections existing
            where existing.device_id = device.id
              and existing.generation = p_generation
              and existing.device_seq = lookup_device_seq;
            if rejected.event_id is not null then
              if rejected.event_id is distinct from lookup_event_id or rejected.payload_hash is distinct from lookup_payload_hash then
                outcome := 'conflict';
                reason := 'payload_conflict';
              else
                outcome := 'rejected';
                reason := rejected.reason;
              end if;
            end if;
          end if;
        end if;
      end if;
    end if;
    results := results || jsonb_build_array(jsonb_build_object(
      'event_id', lookup_event_id,
      'device_seq', lookup_device_seq,
      'payload_hash', lookup_payload_hash,
      'outcome', outcome,
      'reason', reason
    ));
  end loop;
  return jsonb_build_object('generation', p_generation, 'results', results);
end;
$$;

revoke all on function app_private.business_sync_facts(date) from public, anon, authenticated;
revoke all on function app_private.persist_stale_confirmations() from public, anon, authenticated;
revoke all on function app_private.invalidate_stale_confirmations() from public, anon, authenticated;
revoke all on function public.sync_business_status(date) from public, anon;
revoke all on function public.sync_generation_outcomes(integer, jsonb) from public, anon;
grant execute on function public.sync_business_status(date) to authenticated;
grant execute on function public.sync_generation_outcomes(integer, jsonb) to authenticated;
