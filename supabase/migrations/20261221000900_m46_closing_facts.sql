-- M4.6 closing facts and late transactions.
-- Close uploaded, outstanding work, declarations, conflicts, historical
-- confirmation, and current freshness stay separate. A late valid event
-- leaves the day closed and supersedes the current confirmation.
-- Legacy labels stay. schema_version remains 1.

create unique index if not exists business_sync_confirmations_current_idx
  on public.business_sync_confirmations (business_date, close_attempt)
  where superseded_at is null;

create or replace function public.sync_business_status(p_business_date date default null)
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
  historical jsonb;
  current_freshness text := 'unknown';
  business_synced boolean := false;
  confirmation public.business_sync_confirmations;
  current_confirmation public.business_sync_confirmations;
  history jsonb;
begin
  perform app_private.require_status_reader();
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
  if not business_synced then
    update public.business_sync_confirmations
    set superseded_at = pg_catalog.now()
    where business_date = target_date
      and superseded_at is null;
  elsif close_row.record_version is not null then
    insert into public.business_sync_confirmations (business_date, close_attempt, facts)
    select target_date, close_row.record_version, jsonb_build_object(
      'confirmed', true,
      'close_uploaded', close_uploaded,
      'eligible_origin_devices', eligible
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
  order by existing.confirmed_at desc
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
    'confirmation_history', history,
    'current_freshness', current_freshness,
    'eligible_origin_devices', eligible,
    'business_synced', business_synced
  );
end;
$$;

revoke all on function public.sync_business_status(date) from public, anon;
grant execute on function public.sync_business_status(date) to authenticated;
