-- M4.3 declaration ordering and business-status facts.
-- The current Windows kiosk is not required to declare. Missing declarations
-- stay unknown. schema_version remains 1. Synthetic freshness is 30 minutes.

alter table public.app_settings
  add column declaration_freshness_minutes integer not null default 30
  check (declaration_freshness_minutes > 0);

create table public.device_declarations (
  device_id uuid not null references public.kiosk_devices (id) on delete restrict,
  generation integer not null check (generation >= 1),
  declaration_seq bigint not null check (declaration_seq >= 1),
  business_date date not null,
  close_attempt bigint not null check (close_attempt >= 0),
  last_applied_seq bigint not null check (last_applied_seq >= 0),
  last_acked_seq bigint not null check (last_acked_seq >= 0),
  pending_count integer not null check (pending_count >= 0),
  rejected_count integer not null check (rejected_count >= 0),
  held_count integer not null check (held_count >= 0),
  conflict_count integer not null check (conflict_count >= 0),
  declared_at timestamptz not null default pg_catalog.now(),
  freshness_expires_at timestamptz not null,
  primary key (device_id, generation)
);

create table public.device_declaration_history (
  id uuid primary key default gen_random_uuid(),
  device_id uuid not null references public.kiosk_devices (id) on delete restrict,
  generation integer not null,
  declaration_seq bigint not null,
  business_date date,
  close_attempt bigint,
  payload jsonb not null,
  accepted boolean not null,
  reject_reason text,
  declared_at timestamptz not null default pg_catalog.now()
);

create table public.stock_conflicts (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null,
  device_id uuid not null references public.kiosk_devices (id) on delete restrict,
  generation integer not null,
  device_seq bigint not null,
  payload_hash text not null,
  product_id uuid references public.products (id),
  batch_id uuid,
  requested_quantity bigint,
  cloud_quantity bigint,
  inventory_revision bigint,
  reason text not null,
  winning_event_id uuid,
  status text not null default 'open' check (status in ('open', 'resolved')),
  resolution_actor uuid references public.profiles (id),
  resolution_reason text,
  resolved_at timestamptz,
  created_at timestamptz not null default pg_catalog.now()
);

create unique index stock_conflicts_open_event_idx
  on public.stock_conflicts (event_id)
  where status = 'open';

create table public.business_sync_confirmations (
  id uuid primary key default gen_random_uuid(),
  business_date date not null,
  close_attempt bigint not null,
  confirmed_at timestamptz not null default pg_catalog.now(),
  facts jsonb not null,
  superseded_at timestamptz
);

alter table public.device_declarations enable row level security;
alter table public.device_declarations force row level security;
alter table public.device_declaration_history enable row level security;
alter table public.device_declaration_history force row level security;
alter table public.stock_conflicts enable row level security;
alter table public.stock_conflicts force row level security;
alter table public.business_sync_confirmations enable row level security;
alter table public.business_sync_confirmations force row level security;
revoke all on table public.device_declarations, public.device_declaration_history, public.stock_conflicts, public.business_sync_confirmations from public, anon, authenticated;
grant all on table public.device_declarations, public.device_declaration_history, public.stock_conflicts, public.business_sync_confirmations to service_role;

create or replace function app_private.require_declaring_device()
returns public.kiosk_devices
language plpgsql
security definer
set search_path = ''
as $$
declare
  device public.kiosk_devices;
begin
  device := app_private.require_device();
  if not device.origin_enabled then
    raise exception 'device_unauthorized' using errcode = '42501';
  end if;
  return device;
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
  perform app_private.require_active_admin();
end;
$$;

create or replace function app_private.manila_today()
returns date
language sql
stable
set search_path = ''
as $$
  select (pg_catalog.timezone('Asia/Manila', pg_catalog.now()))::date;
$$;

create or replace function public.sync_declare_queue(p_declaration jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  device public.kiosk_devices;
  current_row public.device_declarations;
  close_row public.closing_days;
  freshness integer;
  incoming_seq bigint;
  incoming_generation integer;
  incoming_date date;
  incoming_attempt bigint;
  pending_count integer;
  rejected_count integer;
  held_count integer;
  conflict_count integer;
  last_applied bigint;
  last_acked bigint;
begin
  device := app_private.require_declaring_device();
  if p_declaration is null or jsonb_typeof(p_declaration) is distinct from 'object' then
    return jsonb_build_object('ok', false, 'error', 'invalid_declaration');
  end if;
  if p_declaration ? 'device_id' and nullif(p_declaration->>'device_id', '') is not null
     and (p_declaration->>'device_id')::uuid is distinct from device.id then
    return jsonb_build_object('ok', false, 'error', 'device_mismatch');
  end if;
  incoming_generation := (p_declaration->>'generation')::integer;
  incoming_seq := (p_declaration->>'declaration_seq')::bigint;
  incoming_date := (p_declaration->>'business_date')::date;
  incoming_attempt := coalesce((p_declaration->>'close_attempt')::bigint, 0);
  last_applied := (p_declaration->>'last_applied_seq')::bigint;
  last_acked := (p_declaration->>'last_acked_seq')::bigint;
  pending_count := (p_declaration->>'pending_count')::integer;
  rejected_count := (p_declaration->>'rejected_count')::integer;
  held_count := (p_declaration->>'held_count')::integer;
  conflict_count := (p_declaration->>'conflict_count')::integer;
  if incoming_generation is null or incoming_seq is null or incoming_seq < 1
     or incoming_date is null or last_applied is null or last_acked is null
     or pending_count is null or rejected_count is null or held_count is null or conflict_count is null then
    insert into public.device_declaration_history (device_id, generation, declaration_seq, business_date, close_attempt, payload, accepted, reject_reason)
    values (device.id, coalesce(incoming_generation, device.generation), coalesce(incoming_seq, 0), incoming_date, incoming_attempt, p_declaration, false, 'invalid_declaration');
    return jsonb_build_object('ok', false, 'error', 'invalid_declaration');
  end if;
  if incoming_generation is distinct from device.generation then
    insert into public.device_declaration_history (device_id, generation, declaration_seq, business_date, close_attempt, payload, accepted, reject_reason)
    values (device.id, incoming_generation, incoming_seq, incoming_date, incoming_attempt, p_declaration, false, 'stale_generation');
    return jsonb_build_object('ok', false, 'error', 'stale_generation');
  end if;
  select * into close_row
  from public.closing_days
  where business_date = incoming_date
  for update;
  if close_row.business_date is null then
    if incoming_attempt <> 0 then
      insert into public.device_declaration_history (device_id, generation, declaration_seq, business_date, close_attempt, payload, accepted, reject_reason)
      values (device.id, incoming_generation, incoming_seq, incoming_date, incoming_attempt, p_declaration, false, 'wrong_attempt');
      return jsonb_build_object('ok', false, 'error', 'wrong_attempt');
    end if;
  elsif incoming_attempt is distinct from close_row.record_version then
    insert into public.device_declaration_history (device_id, generation, declaration_seq, business_date, close_attempt, payload, accepted, reject_reason)
    values (device.id, incoming_generation, incoming_seq, incoming_date, incoming_attempt, p_declaration, false, 'wrong_attempt');
    return jsonb_build_object('ok', false, 'error', 'wrong_attempt');
  end if;
  select * into current_row
  from public.device_declarations
  where device_id = device.id and generation = device.generation
  for update;
  if current_row.device_id is not null and incoming_seq <= current_row.declaration_seq then
    insert into public.device_declaration_history (device_id, generation, declaration_seq, business_date, close_attempt, payload, accepted, reject_reason)
    values (device.id, incoming_generation, incoming_seq, incoming_date, incoming_attempt, p_declaration, false, 'stale_declaration');
    return jsonb_build_object('ok', false, 'error', 'stale_declaration');
  end if;
  if pending_count = 0 and (
       exists (
         select 1 from public.sync_rejections rejected
         where rejected.device_id = device.id and rejected.generation = device.generation
       )
       or exists (
         select 1 from public.stock_conflicts conflicts
         where conflicts.device_id = device.id and conflicts.status = 'open'
       )
     ) then
    insert into public.device_declaration_history (device_id, generation, declaration_seq, business_date, close_attempt, payload, accepted, reject_reason)
    values (device.id, incoming_generation, incoming_seq, incoming_date, incoming_attempt, p_declaration, false, 'empty_claim_contradicted');
    return jsonb_build_object('ok', false, 'error', 'empty_claim_contradicted');
  end if;
  select declaration_freshness_minutes into freshness from public.app_settings where id = 1;
  insert into public.device_declarations (
    device_id, generation, declaration_seq, business_date, close_attempt,
    last_applied_seq, last_acked_seq, pending_count, rejected_count, held_count, conflict_count,
    declared_at, freshness_expires_at
  ) values (
    device.id, device.generation, incoming_seq, incoming_date, incoming_attempt,
    last_applied, last_acked, pending_count, rejected_count, held_count, conflict_count,
    pg_catalog.now(), pg_catalog.now() + make_interval(mins => freshness)
  )
  on conflict (device_id, generation) do update
  set declaration_seq = excluded.declaration_seq,
      business_date = excluded.business_date,
      close_attempt = excluded.close_attempt,
      last_applied_seq = excluded.last_applied_seq,
      last_acked_seq = excluded.last_acked_seq,
      pending_count = excluded.pending_count,
      rejected_count = excluded.rejected_count,
      held_count = excluded.held_count,
      conflict_count = excluded.conflict_count,
      declared_at = excluded.declared_at,
      freshness_expires_at = excluded.freshness_expires_at;
  insert into public.device_declaration_history (device_id, generation, declaration_seq, business_date, close_attempt, payload, accepted, reject_reason)
  values (device.id, incoming_generation, incoming_seq, incoming_date, incoming_attempt, p_declaration, true, null);
  return jsonb_build_object('ok', true, 'declaration_seq', incoming_seq, 'device_id', device.id, 'generation', device.generation);
end;
$$;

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
  unknown_devices integer := 0;
  pending_devices integer := 0;
  stale_devices integer := 0;
  open_conflicts integer;
  close_uploaded boolean := false;
  known_pending boolean := false;
  unknown_device boolean := false;
  unresolved boolean := false;
  historical jsonb;
  current_freshness text := 'unknown';
  business_synced boolean := false;
  confirmation public.business_sync_confirmations;
begin
  perform app_private.require_status_reader();
  select * into close_row from public.closing_days where business_date = target_date;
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
  unresolved := open_conflicts > 0
    or exists (select 1 from public.sync_rejections);
  if eligible = 0 then
    unknown_device := true;
  else
    select
      count(*) filter (
        where declared.device_id is null
           or declared.business_date is distinct from target_date
           or (close_uploaded and declared.close_attempt is distinct from close_row.record_version)
      )::integer,
      count(*) filter (
        where declared.device_id is not null
          and declared.freshness_expires_at <= pg_catalog.now()
      )::integer,
      count(*) filter (
        where declared.device_id is not null
          and (
            declared.pending_count > 0
            or declared.rejected_count > 0
            or declared.held_count > 0
            or declared.conflict_count > 0
          )
      )::integer
    into unknown_devices, stale_devices, pending_devices
    from public.kiosk_devices devices
    left join public.device_declarations declared
      on declared.device_id = devices.id
     and declared.generation = devices.generation
    where devices.device_class = 'windows_kiosk'
      and devices.activation_state = 'active'
      and devices.revoked_at is null
      and devices.origin_enabled;
    unknown_device := unknown_devices > 0 or stale_devices > 0;
    known_pending := pending_devices > 0 or unresolved;
  end if;
  if unknown_device then
    current_freshness := case when stale_devices > 0 and unknown_devices = 0 then 'stale' else 'unknown' end;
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
  if business_synced then
    insert into public.business_sync_confirmations (business_date, close_attempt, facts)
    select target_date, close_row.record_version, jsonb_build_object('confirmed', true)
    where not exists (
      select 1 from public.business_sync_confirmations existing
      where existing.business_date = target_date
        and existing.close_attempt = close_row.record_version
        and existing.superseded_at is null
    );
  end if;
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
  return jsonb_build_object(
    'business_date', target_date,
    'close_uploaded', close_uploaded,
    'close_attempt', close_row.record_version,
    'known_pending', known_pending,
    'unknown_device', unknown_device,
    'unresolved_conflicts', unresolved,
    'historical_confirmation', historical,
    'current_freshness', current_freshness,
    'eligible_origin_devices', eligible,
    'business_synced', business_synced
  );
end;
$$;

revoke all on function app_private.require_declaring_device() from public, anon, authenticated;
revoke all on function app_private.require_status_reader() from public, anon, authenticated;
revoke all on function app_private.manila_today() from public, anon, authenticated;
revoke all on function public.sync_declare_queue(jsonb) from public, anon;
revoke all on function public.sync_business_status(date) from public, anon;
grant execute on function public.sync_declare_queue(jsonb) to authenticated;
grant execute on function public.sync_business_status(date) to authenticated;
