-- M4 Item 5 registration lifecycle.
-- Existing accepted migrations stay unchanged. schema_version remains 1.
-- Android origin stays false. Windows kiosk origin rights stay on the accepted path.

alter table public.kiosk_devices
  add column bound_profile_id uuid references public.profiles (id) on delete restrict;

alter table public.kiosk_devices
  add constraint kiosk_devices_binding_class check (
    bound_profile_id is null
    or device_class in ('admin_android', 'staff_android')
  );

create index kiosk_devices_bound_profile_idx
  on public.kiosk_devices (bound_profile_id)
  where bound_profile_id is not null;

create table public.device_registration_requests (
  id uuid primary key default gen_random_uuid(),
  request_origin text not null check (request_origin in ('person', 'device', 'administrator')),
  status text not null default 'pending' check (status in ('pending', 'approved', 'refused', 'cancelled')),
  label text not null check (length(btrim(label)) > 0),
  requested_class text check (requested_class is null or requested_class in ('admin_android', 'staff_android')),
  intended_profile_id uuid references public.profiles (id) on delete restrict,
  device_id uuid references public.kiosk_devices (id) on delete restrict,
  device_auth_user_id uuid references auth.users (id) on delete restrict,
  requested_by_auth_user_id uuid not null references auth.users (id) on delete restrict,
  pairing_code_hash text,
  pairing_claimed_at timestamptz,
  decided_at timestamptz,
  decided_by_profile_id uuid references public.profiles (id) on delete restrict,
  created_at timestamptz not null default pg_catalog.now(),
  constraint device_registration_person_binding check (
    request_origin <> 'person' or intended_profile_id is not null
  ),
  constraint device_registration_admin_binding check (
    request_origin <> 'administrator' or intended_profile_id is not null
  )
);

create unique index device_registration_one_pending_device
  on public.device_registration_requests (device_auth_user_id)
  where status = 'pending' and device_auth_user_id is not null;

create unique index device_registration_pairing_hash
  on public.device_registration_requests (pairing_code_hash)
  where pairing_code_hash is not null and status = 'pending';

create table public.device_lifecycle_audit (
  id uuid primary key default gen_random_uuid(),
  action text not null check (action in (
    'registration_requested', 'registration_claimed', 'registration_approved',
    'registration_refused', 'device_disabled', 'device_revoked', 'device_replaced'
  )),
  device_id uuid references public.kiosk_devices (id) on delete restrict,
  request_id uuid references public.device_registration_requests (id) on delete restrict,
  actor_profile_id uuid references public.profiles (id) on delete restrict,
  actor_auth_user_id uuid,
  bound_profile_id uuid references public.profiles (id) on delete restrict,
  device_class text,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default pg_catalog.now()
);

alter table public.device_registration_requests enable row level security;
alter table public.device_registration_requests force row level security;
alter table public.device_lifecycle_audit enable row level security;
alter table public.device_lifecycle_audit force row level security;
revoke all on table public.device_registration_requests from public, anon, authenticated;
revoke all on table public.device_lifecycle_audit from public, anon, authenticated;
grant all on table public.device_registration_requests to service_role;
grant all on table public.device_lifecycle_audit to service_role;
grant select on table public.device_registration_requests to authenticated;
grant select on table public.device_lifecycle_audit to authenticated;

create policy registration_admin_read on public.device_registration_requests
  for select to authenticated
  using (app_private.is_active_admin());
create policy device_audit_admin_read on public.device_lifecycle_audit
  for select to authenticated
  using (app_private.is_active_admin());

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
       or new.revoked_at is distinct from old.revoked_at
       or new.bound_profile_id is distinct from old.bound_profile_id then
      raise exception 'device_privilege_locked' using errcode = '42501';
    end if;
  end if;
  return new;
end;
$$;

create or replace function app_private.pairing_hash(p_code text)
returns text
language sql
immutable
set search_path = ''
as $$
  select encode(extensions.digest(pg_catalog.convert_to(p_code, 'UTF8'), 'sha256'), 'hex');
$$;

create or replace function app_private.new_pairing_code()
returns text
language sql
volatile
set search_path = ''
as $$
  select encode(extensions.gen_random_bytes(16), 'hex');
$$;

create or replace function app_private.caller_profile()
returns public.profiles
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  actor public.profiles;
begin
  select * into actor
  from public.profiles
  where auth_user_id = auth.uid()
    and disabled_at is null;
  return actor;
end;
$$;

create or replace function app_private.caller_is_device_principal()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.kiosk_devices where auth_user_id = auth.uid()
  ) or not exists (
    select 1 from public.profiles where auth_user_id = auth.uid()
  );
$$;

create or replace function app_private.write_device_audit(
  p_action text,
  p_device_id uuid,
  p_request_id uuid,
  p_actor_profile_id uuid,
  p_bound_profile_id uuid,
  p_device_class text,
  p_details jsonb
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.device_lifecycle_audit (
    action, device_id, request_id, actor_profile_id, actor_auth_user_id,
    bound_profile_id, device_class, details
  ) values (
    p_action, p_device_id, p_request_id, p_actor_profile_id, auth.uid(),
    p_bound_profile_id, p_device_class, coalesce(p_details, '{}'::jsonb)
  );
end;
$$;

create or replace function app_private.ensure_pending_device(p_auth_user_id uuid, p_label text)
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
  where auth_user_id = p_auth_user_id
  for update;
  if device.id is null then
    insert into public.kiosk_devices (auth_user_id, label, device_class, activation_state, origin_enabled)
    values (p_auth_user_id, btrim(p_label), 'unclassified', 'pending', false)
    returning * into device;
    return device;
  end if;
  if device.revoked_at is not null
     or device.activation_state in ('active', 'disabled')
     or device.device_class = 'windows_kiosk' then
    raise exception 'device_registration_refused' using errcode = '42501';
  end if;
  return device;
end;
$$;

create or replace function public.request_device_registration(p_label text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  device public.kiosk_devices;
  existing public.device_registration_requests;
  request_id uuid;
begin
  if auth.uid() is null then
    raise exception 'device_registration_refused' using errcode = '42501';
  end if;
  if exists (select 1 from public.profiles where auth_user_id = auth.uid()) then
    raise exception 'device_registration_refused' using errcode = '42501';
  end if;
  if p_label is null or length(btrim(p_label)) = 0 then
    return jsonb_build_object('ok', false, 'error', 'label_required');
  end if;
  device := app_private.ensure_pending_device(auth.uid(), p_label);
  select * into existing
  from public.device_registration_requests
  where device_auth_user_id = auth.uid() and status = 'pending'
  for update;
  if existing.id is not null then
    return jsonb_build_object(
      'ok', true,
      'request_id', existing.id,
      'device_id', device.id,
      'status', 'pending',
      'duplicate', true
    );
  end if;
  insert into public.device_registration_requests (
    request_origin, label, device_id, device_auth_user_id, requested_by_auth_user_id
  ) values (
    'device', btrim(p_label), device.id, auth.uid(), auth.uid()
  ) returning id into request_id;
  perform app_private.write_device_audit(
    'registration_requested', device.id, request_id, null, null, device.device_class,
    jsonb_build_object('origin', 'device')
  );
  return jsonb_build_object('ok', true, 'request_id', request_id, 'device_id', device.id, 'status', 'pending');
end;
$$;

create or replace function public.request_own_device_registration(p_label text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor public.profiles;
  request_id uuid;
  pairing text;
begin
  actor := app_private.caller_profile();
  if actor.id is null then
    raise exception 'active_account_required' using errcode = '42501';
  end if;
  if exists (select 1 from public.kiosk_devices where auth_user_id = auth.uid()) then
    raise exception 'device_registration_refused' using errcode = '42501';
  end if;
  if p_label is null or length(btrim(p_label)) = 0 then
    return jsonb_build_object('ok', false, 'error', 'label_required');
  end if;
  pairing := app_private.new_pairing_code();
  insert into public.device_registration_requests (
    request_origin, label, intended_profile_id, requested_by_auth_user_id, pairing_code_hash,
    requested_class
  ) values (
    'person', btrim(p_label), actor.id, auth.uid(), app_private.pairing_hash(pairing),
    case when actor.role = 'admin' then 'admin_android' else 'staff_android' end
  ) returning id into request_id;
  perform app_private.write_device_audit(
    'registration_requested', null, request_id, actor.id, actor.id, null,
    jsonb_build_object('origin', 'person')
  );
  return jsonb_build_object(
    'ok', true,
    'request_id', request_id,
    'status', 'pending',
    'pairing_code', pairing,
    'intended_profile_id', actor.id
  );
end;
$$;

create or replace function public.admin_create_device_registration(
  p_profile_id uuid,
  p_device_class text,
  p_label text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor public.profiles;
  target public.profiles;
  request_id uuid;
  pairing text;
begin
  actor := app_private.require_active_admin();
  if p_device_class not in ('admin_android', 'staff_android') then
    return jsonb_build_object('ok', false, 'error', 'class_not_allowed');
  end if;
  if p_label is null or length(btrim(p_label)) = 0 then
    return jsonb_build_object('ok', false, 'error', 'label_required');
  end if;
  select * into target from public.profiles where id = p_profile_id;
  if target.id is null or target.disabled_at is not null then
    return jsonb_build_object('ok', false, 'error', 'profile_unavailable');
  end if;
  if (p_device_class = 'admin_android' and target.role is distinct from 'admin')
     or (p_device_class = 'staff_android' and target.role is distinct from 'staff') then
    return jsonb_build_object('ok', false, 'error', 'binding_mismatch');
  end if;
  pairing := app_private.new_pairing_code();
  insert into public.device_registration_requests (
    request_origin, label, requested_class, intended_profile_id,
    requested_by_auth_user_id, pairing_code_hash
  ) values (
    'administrator', btrim(p_label), p_device_class, target.id,
    auth.uid(), app_private.pairing_hash(pairing)
  ) returning id into request_id;
  perform app_private.write_device_audit(
    'registration_requested', null, request_id, actor.id, target.id, p_device_class,
    jsonb_build_object('origin', 'administrator')
  );
  return jsonb_build_object(
    'ok', true,
    'request_id', request_id,
    'status', 'pending',
    'pairing_code', pairing,
    'intended_profile_id', target.id
  );
end;
$$;

create or replace function public.claim_device_registration(p_pairing_code text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  request_row public.device_registration_requests;
  device public.kiosk_devices;
begin
  if auth.uid() is null or p_pairing_code is null or length(btrim(p_pairing_code)) = 0 then
    raise exception 'device_registration_refused' using errcode = '42501';
  end if;
  if exists (select 1 from public.profiles where auth_user_id = auth.uid()) then
    raise exception 'device_registration_refused' using errcode = '42501';
  end if;
  select * into request_row
  from public.device_registration_requests
  where pairing_code_hash = app_private.pairing_hash(btrim(p_pairing_code))
    and status = 'pending'
  for update;
  if request_row.id is null then
    return jsonb_build_object('ok', false, 'error', 'pairing_invalid');
  end if;
  if request_row.device_auth_user_id is not null then
    if request_row.device_auth_user_id = auth.uid() then
      return jsonb_build_object(
        'ok', true, 'request_id', request_row.id, 'device_id', request_row.device_id,
        'status', 'pending', 'duplicate', true
      );
    end if;
    return jsonb_build_object('ok', false, 'error', 'pairing_already_claimed');
  end if;
  device := app_private.ensure_pending_device(auth.uid(), request_row.label);
  update public.device_registration_requests
  set device_id = device.id,
      device_auth_user_id = auth.uid(),
      pairing_claimed_at = pg_catalog.now(),
      pairing_code_hash = null
  where id = request_row.id;
  perform app_private.write_device_audit(
    'registration_claimed', device.id, request_row.id, request_row.intended_profile_id,
    request_row.intended_profile_id, device.device_class,
    jsonb_build_object('origin', request_row.request_origin)
  );
  return jsonb_build_object('ok', true, 'request_id', request_row.id, 'device_id', device.id, 'status', 'pending');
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
begin
  actor := app_private.require_active_admin();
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
       and device.device_class is not distinct from coalesce(p_device_class, device.device_class)
       and device.bound_profile_id is not distinct from coalesce(p_profile_id, device.bound_profile_id) then
      return jsonb_build_object('ok', true, 'device_id', device.id, 'duplicate', true);
    end if;
    return jsonb_build_object('ok', false, 'error', 'approval_conflict');
  end if;
  if request_row.status is distinct from 'pending' then
    return jsonb_build_object('ok', false, 'error', 'request_not_pending');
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
    return jsonb_build_object('ok', false, 'error', 'profile_unavailable');
  end if;
  if (chosen_class = 'admin_android' and target.role is distinct from 'admin')
     or (chosen_class = 'staff_android' and target.role is distinct from 'staff') then
    return jsonb_build_object('ok', false, 'error', 'binding_mismatch');
  end if;
  select * into device from public.kiosk_devices where id = request_row.device_id for update;
  if device.id is null or device.revoked_at is not null or device.device_class = 'windows_kiosk' then
    return jsonb_build_object('ok', false, 'error', 'device_unavailable');
  end if;
  if device.activation_state = 'active' then
    return jsonb_build_object('ok', false, 'error', 'already_active');
  end if;
  update public.kiosk_devices
  set device_class = chosen_class,
      activation_state = 'active',
      origin_enabled = false,
      bound_profile_id = target.id,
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
    'origin_enabled', false
  );
end;
$$;

create or replace function public.admin_disable_device(p_device_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor public.profiles;
  device public.kiosk_devices;
begin
  actor := app_private.require_active_admin();
  select * into device from public.kiosk_devices where id = p_device_id for update;
  if device.id is null then
    return jsonb_build_object('ok', false, 'error', 'missing_device');
  end if;
  update public.kiosk_devices
  set activation_state = 'disabled',
      origin_enabled = false
  where id = p_device_id;
  perform app_private.write_device_audit(
    'device_disabled', device.id, null, actor.id, device.bound_profile_id, device.device_class, '{}'::jsonb
  );
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.admin_revoke_device(p_device_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor public.profiles;
  current_generation integer;
  bound uuid;
  class_name text;
begin
  actor := app_private.require_active_admin();
  update public.kiosk_devices
  set revoked_at = coalesce(revoked_at, pg_catalog.now()),
      activation_state = 'disabled',
      origin_enabled = false
  where id = p_device_id
  returning generation, bound_profile_id, device_class
    into current_generation, bound, class_name;
  if current_generation is null then
    return jsonb_build_object('ok', false, 'error', 'missing_device');
  end if;
  perform app_private.enqueue_command(
    'device_revoked',
    jsonb_build_object('device_id', p_device_id, 'generation', current_generation),
    null
  );
  perform app_private.write_device_audit(
    'device_revoked', p_device_id, null, actor.id, bound, class_name,
    jsonb_build_object('generation', current_generation)
  );
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.admin_replace_device(p_device_id uuid, p_label text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor public.profiles;
  device public.kiosk_devices;
  created jsonb;
begin
  actor := app_private.require_active_admin();
  select * into device from public.kiosk_devices where id = p_device_id for update;
  if device.id is null then
    return jsonb_build_object('ok', false, 'error', 'missing_device');
  end if;
  if device.device_class not in ('admin_android', 'staff_android') or device.bound_profile_id is null then
    return jsonb_build_object('ok', false, 'error', 'replacement_not_allowed');
  end if;
  if p_label is null or length(btrim(p_label)) = 0 then
    return jsonb_build_object('ok', false, 'error', 'label_required');
  end if;
  perform public.admin_revoke_device(p_device_id);
  created := public.admin_create_device_registration(device.bound_profile_id, device.device_class, p_label);
  if created ->> 'ok' is distinct from 'true' then
    return created;
  end if;
  perform app_private.write_device_audit(
    'device_replaced', device.id, (created ->> 'request_id')::uuid, actor.id,
    device.bound_profile_id, device.device_class,
    jsonb_build_object('replacement_request_id', created ->> 'request_id')
  );
  return jsonb_build_object(
    'ok', true,
    'revoked_device_id', device.id,
    'request_id', created ->> 'request_id',
    'pairing_code', created ->> 'pairing_code'
  );
end;
$$;

create or replace function public.admin_list_devices()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform app_private.require_active_admin();
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', devices.id,
      'label', devices.label,
      'device_class', devices.device_class,
      'activation_state', devices.activation_state,
      'origin_enabled', devices.origin_enabled,
      'bound_profile_id', devices.bound_profile_id,
      'bound_display_name', profiles.display_name,
      'bound_role', profiles.role,
      'generation', devices.generation,
      'revoked', devices.revoked_at is not null,
      'created_at', devices.created_at
    ) order by devices.created_at, devices.id)
    from public.kiosk_devices devices
    left join public.profiles profiles on profiles.id = devices.bound_profile_id
  ), '[]'::jsonb);
end;
$$;

create or replace function public.admin_list_device_registrations()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform app_private.require_active_admin();
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', requests.id,
      'request_origin', requests.request_origin,
      'status', requests.status,
      'label', requests.label,
      'requested_class', requests.requested_class,
      'intended_profile_id', requests.intended_profile_id,
      'intended_display_name', profiles.display_name,
      'device_id', requests.device_id,
      'claimed', requests.device_id is not null,
      'created_at', requests.created_at
    ) order by requests.created_at, requests.id)
    from public.device_registration_requests requests
    left join public.profiles profiles on profiles.id = requests.intended_profile_id
  ), '[]'::jsonb);
end;
$$;

revoke all on function app_private.pairing_hash(text) from public, anon, authenticated;
revoke all on function app_private.new_pairing_code() from public, anon, authenticated;
revoke all on function app_private.caller_profile() from public, anon, authenticated;
revoke all on function app_private.caller_is_device_principal() from public, anon, authenticated;
revoke all on function app_private.write_device_audit(text, uuid, uuid, uuid, uuid, text, jsonb) from public, anon, authenticated;
revoke all on function app_private.ensure_pending_device(uuid, text) from public, anon, authenticated;
revoke all on function public.request_device_registration(text) from public, anon;
revoke all on function public.request_own_device_registration(text) from public, anon;
revoke all on function public.admin_create_device_registration(uuid, text, text) from public, anon;
revoke all on function public.claim_device_registration(text) from public, anon;
revoke all on function public.admin_approve_device_registration(uuid, text, uuid) from public, anon;
revoke all on function public.admin_disable_device(uuid) from public, anon;
revoke all on function public.admin_replace_device(uuid, text) from public, anon;
revoke all on function public.admin_list_devices() from public, anon;
revoke all on function public.admin_list_device_registrations() from public, anon;
grant execute on function public.request_device_registration(text) to authenticated;
grant execute on function public.request_own_device_registration(text) to authenticated;
grant execute on function public.admin_create_device_registration(uuid, text, text) to authenticated;
grant execute on function public.claim_device_registration(text) to authenticated;
grant execute on function public.admin_approve_device_registration(uuid, text, uuid) to authenticated;
grant execute on function public.admin_disable_device(uuid) to authenticated;
grant execute on function public.admin_replace_device(uuid, text) to authenticated;
grant execute on function public.admin_list_devices() to authenticated;
grant execute on function public.admin_list_device_registrations() to authenticated;
grant execute on function public.admin_revoke_device(uuid) to authenticated;
