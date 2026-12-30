-- M4 Item 5.1 registration and authorization hardening.
-- Historical migrations stay unchanged. schema_version remains 1.
-- Android origin stays false. Pairing codes last 15 minutes. Approval lasts 24 hours.

alter table public.device_registration_requests
  add column if not exists pairing_expires_at timestamptz,
  add column if not exists approval_expires_at timestamptz;

update public.device_registration_requests
set pairing_expires_at = coalesce(pairing_expires_at, created_at + interval '15 minutes'),
    approval_expires_at = coalesce(approval_expires_at, created_at + interval '24 hours')
where pairing_expires_at is null
   or approval_expires_at is null;

alter table public.device_registration_requests
  alter column pairing_expires_at set default (pg_catalog.now() + interval '15 minutes'),
  alter column approval_expires_at set default (pg_catalog.now() + interval '24 hours'),
  alter column pairing_expires_at set not null,
  alter column approval_expires_at set not null;

alter table public.device_registration_requests
  drop constraint if exists device_registration_requests_status_check;
alter table public.device_registration_requests
  add constraint device_registration_requests_status_check
  check (status in ('pending', 'approved', 'refused', 'cancelled', 'expired'));

alter table public.device_lifecycle_audit
  drop constraint if exists device_lifecycle_audit_action_check;
alter table public.device_lifecycle_audit
  add constraint device_lifecycle_audit_action_check
  check (action in (
    'registration_requested', 'registration_claimed', 'registration_approved',
    'registration_refused', 'registration_cancelled', 'registration_expired',
    'device_disabled', 'device_revoked', 'device_replaced'
  ));

create or replace function app_private.session_is_current()
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  claims json;
  session_id uuid;
  session_created timestamptz;
  session_owner uuid;
  changed_at timestamptz;
begin
  begin
    claims := nullif(pg_catalog.current_setting('request.jwt.claims', true), '')::json;
  exception when others then
    claims := null;
  end;
  session_id := nullif(claims ->> 'session_id', '')::uuid;
  if session_id is null then
    return false;
  end if;
  select sessions.created_at, sessions.user_id
    into session_created, session_owner
  from auth.sessions sessions
  where sessions.id = session_id;
  if session_created is null or session_owner is distinct from auth.uid() then
    return false;
  end if;
  select profiles.credentials_changed_at into changed_at
  from public.profiles profiles
  where profiles.auth_user_id = auth.uid();
  if changed_at is not null and session_created < changed_at then
    return false;
  end if;
  return true;
end;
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
  if not app_private.session_is_current() then
    return null;
  end if;
  select * into actor
  from public.profiles
  where auth_user_id = auth.uid()
    and disabled_at is null;
  return actor;
end;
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
  if not app_private.session_is_current() then
    raise exception 'device_unauthorized' using errcode = '42501';
  end if;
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
  if not app_private.session_is_current() then
    raise exception 'device_unauthorized' using errcode = '42501';
  end if;
  select * into device
  from public.kiosk_devices
  where auth_user_id = auth.uid()
  for update;
  if device.id is null
     or device.revoked_at is not null
     or device.activation_state is distinct from 'active'
     or device.device_class is distinct from p_class
     or device.origin_enabled
     or device.bound_profile_id is null
     or device.bound_credential_epoch is null then
    raise exception 'device_unauthorized' using errcode = '42501';
  end if;
  select * into bound
  from public.profiles
  where id = device.bound_profile_id;
  if bound.id is null
     or bound.disabled_at is not null
     or bound.credential_epoch is distinct from device.bound_credential_epoch
     or (p_class = 'admin_android' and bound.role is distinct from 'admin')
     or (p_class = 'staff_android' and bound.role is distinct from 'staff') then
    raise exception 'device_unauthorized' using errcode = '42501';
  end if;
  return device;
end;
$$;

create or replace function app_private.close_registration_request(
  p_request_id uuid,
  p_status text,
  p_action text,
  p_actor_profile_id uuid
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  request_row public.device_registration_requests;
begin
  update public.device_registration_requests
  set status = p_status,
      pairing_code_hash = case when p_status = 'expired' then pairing_code_hash else null end,
      decided_at = pg_catalog.now(),
      decided_by_profile_id = p_actor_profile_id
  where id = p_request_id
    and status = 'pending'
  returning * into request_row;
  if request_row.id is null then
    return;
  end if;
  perform app_private.write_device_audit(
    p_action, request_row.device_id, request_row.id, p_actor_profile_id,
    request_row.intended_profile_id, request_row.requested_class,
    jsonb_build_object('origin', request_row.request_origin, 'status', p_status)
  );
end;
$$;

create or replace function app_private.expire_stale_registrations()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  request_row public.device_registration_requests;
begin
  for request_row in
    select *
    from public.device_registration_requests
    where status = 'pending'
      and (
        (device_id is null and pairing_expires_at <= pg_catalog.now())
        or approval_expires_at <= pg_catalog.now()
      )
    for update
  loop
    perform app_private.close_registration_request(
      request_row.id, 'expired', 'registration_expired', null
    );
  end loop;
end;
$$;

create or replace function app_private.close_ineligible_registrations(
  p_device_id uuid,
  p_profile_id uuid,
  p_actor_profile_id uuid
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  request_row public.device_registration_requests;
begin
  for request_row in
    select *
    from public.device_registration_requests
    where status = 'pending'
      and (
        (p_device_id is not null and device_id = p_device_id)
        or (p_profile_id is not null and intended_profile_id = p_profile_id)
      )
    for update
  loop
    perform app_private.close_registration_request(
      request_row.id, 'cancelled', 'registration_cancelled', p_actor_profile_id
    );
  end loop;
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
  if auth.uid() is null or not app_private.session_is_current() then
    raise exception 'device_registration_refused' using errcode = '42501';
  end if;
  if exists (select 1 from public.profiles where auth_user_id = auth.uid()) then
    raise exception 'device_registration_refused' using errcode = '42501';
  end if;
  if p_label is null or length(btrim(p_label)) = 0 then
    return jsonb_build_object('ok', false, 'error', 'label_required');
  end if;
  perform app_private.expire_stale_registrations();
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
    request_origin, label, device_id, device_auth_user_id, requested_by_auth_user_id,
    pairing_expires_at, approval_expires_at
  ) values (
    'device', btrim(p_label), device.id, auth.uid(), auth.uid(),
    pg_catalog.now() + interval '15 minutes',
    pg_catalog.now() + interval '24 hours'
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
  perform app_private.expire_stale_registrations();
  pairing := app_private.new_pairing_code();
  insert into public.device_registration_requests (
    request_origin, label, intended_profile_id, requested_by_auth_user_id, pairing_code_hash,
    requested_class, pairing_expires_at, approval_expires_at
  ) values (
    'person', btrim(p_label), actor.id, auth.uid(), app_private.pairing_hash(pairing),
    case when actor.role = 'admin' then 'admin_android' else 'staff_android' end,
    pg_catalog.now() + interval '15 minutes',
    pg_catalog.now() + interval '24 hours'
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
  perform app_private.expire_stale_registrations();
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
    requested_by_auth_user_id, pairing_code_hash, pairing_expires_at, approval_expires_at
  ) values (
    'administrator', btrim(p_label), p_device_class, target.id,
    auth.uid(), app_private.pairing_hash(pairing),
    pg_catalog.now() + interval '15 minutes',
    pg_catalog.now() + interval '24 hours'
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
  if auth.uid() is null or not app_private.session_is_current()
     or p_pairing_code is null or length(btrim(p_pairing_code)) = 0 then
    raise exception 'device_registration_refused' using errcode = '42501';
  end if;
  if exists (select 1 from public.profiles where auth_user_id = auth.uid()) then
    raise exception 'device_registration_refused' using errcode = '42501';
  end if;
  perform app_private.expire_stale_registrations();
  select * into request_row
  from public.device_registration_requests
  where pairing_code_hash = app_private.pairing_hash(btrim(p_pairing_code))
  for update;
  if request_row.id is null then
    select * into request_row
    from public.device_registration_requests
    where device_auth_user_id = auth.uid()
      and status = 'pending'
    for update;
    if request_row.id is not null then
      return jsonb_build_object(
        'ok', true, 'request_id', request_row.id, 'device_id', request_row.device_id,
        'status', 'pending', 'duplicate', true
      );
    end if;
    return jsonb_build_object('ok', false, 'error', 'pairing_invalid');
  end if;
  if request_row.status = 'expired'
     or (request_row.status = 'pending' and request_row.device_id is null and request_row.pairing_expires_at <= pg_catalog.now()) then
    if request_row.status = 'pending' then
      perform app_private.close_registration_request(request_row.id, 'expired', 'registration_expired', null);
    end if;
    return jsonb_build_object('ok', false, 'error', 'pairing_expired');
  end if;
  if request_row.status is distinct from 'pending' then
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
  perform app_private.expire_stale_registrations();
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
       and device.revoked_at is null
       and device.device_class is not distinct from coalesce(p_device_class, device.device_class)
       and device.bound_profile_id is not distinct from coalesce(p_profile_id, device.bound_profile_id) then
      return jsonb_build_object('ok', true, 'device_id', device.id, 'duplicate', true);
    end if;
    return jsonb_build_object('ok', false, 'error', 'approval_conflict');
  end if;
  if request_row.status is distinct from 'pending' then
    return jsonb_build_object('ok', false, 'error', 'request_not_pending');
  end if;
  if request_row.approval_expires_at <= pg_catalog.now() then
    perform app_private.close_registration_request(request_row.id, 'expired', 'registration_expired', actor.id);
    return jsonb_build_object('ok', false, 'error', 'request_expired');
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
    perform app_private.close_registration_request(request_row.id, 'cancelled', 'registration_cancelled', actor.id);
    return jsonb_build_object('ok', false, 'error', 'profile_unavailable');
  end if;
  if (chosen_class = 'admin_android' and target.role is distinct from 'admin')
     or (chosen_class = 'staff_android' and target.role is distinct from 'staff') then
    return jsonb_build_object('ok', false, 'error', 'binding_mismatch');
  end if;
  select * into device from public.kiosk_devices where id = request_row.device_id for update;
  if device.id is null
     or device.revoked_at is not null
     or device.device_class = 'windows_kiosk'
     or device.activation_state is distinct from 'pending' then
    perform app_private.close_registration_request(request_row.id, 'cancelled', 'registration_cancelled', actor.id);
    return jsonb_build_object('ok', false, 'error', 'device_unavailable');
  end if;
  update public.kiosk_devices
  set device_class = chosen_class,
      activation_state = 'active',
      origin_enabled = false,
      bound_profile_id = target.id,
      bound_credential_epoch = target.credential_epoch,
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

create or replace function public.admin_cancel_device_registration(p_request_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor public.profiles;
  request_row public.device_registration_requests;
begin
  actor := app_private.require_active_admin();
  perform app_private.expire_stale_registrations();
  select * into request_row
  from public.device_registration_requests
  where id = p_request_id
  for update;
  if request_row.id is null then
    return jsonb_build_object('ok', false, 'error', 'missing_request');
  end if;
  if request_row.status = 'cancelled' then
    return jsonb_build_object('ok', true, 'duplicate', true);
  end if;
  if request_row.status is distinct from 'pending' then
    return jsonb_build_object('ok', false, 'error', 'request_not_pending');
  end if;
  perform app_private.close_registration_request(request_row.id, 'cancelled', 'registration_cancelled', actor.id);
  return jsonb_build_object('ok', true, 'status', 'cancelled');
end;
$$;

create or replace function public.admin_refuse_device_registration(p_request_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor public.profiles;
  request_row public.device_registration_requests;
begin
  actor := app_private.require_active_admin();
  perform app_private.expire_stale_registrations();
  select * into request_row
  from public.device_registration_requests
  where id = p_request_id
  for update;
  if request_row.id is null then
    return jsonb_build_object('ok', false, 'error', 'missing_request');
  end if;
  if request_row.status = 'refused' then
    return jsonb_build_object('ok', true, 'duplicate', true);
  end if;
  if request_row.status is distinct from 'pending' then
    return jsonb_build_object('ok', false, 'error', 'request_not_pending');
  end if;
  perform app_private.close_registration_request(request_row.id, 'refused', 'registration_refused', actor.id);
  return jsonb_build_object('ok', true, 'status', 'refused');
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
  if device.device_class = 'windows_kiosk' then
    return jsonb_build_object('ok', false, 'error', 'device_unavailable');
  end if;
  if device.revoked_at is not null then
    return jsonb_build_object('ok', false, 'error', 'device_unavailable');
  end if;
  if device.activation_state = 'disabled' then
    perform app_private.close_ineligible_registrations(device.id, null, actor.id);
    return jsonb_build_object('ok', true, 'duplicate', true);
  end if;
  update public.kiosk_devices
  set activation_state = 'disabled',
      origin_enabled = false
  where id = p_device_id;
  perform app_private.close_ineligible_registrations(device.id, null, actor.id);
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
  perform app_private.close_ineligible_registrations(p_device_id, null, actor.id);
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
  target public.profiles;
  created jsonb;
begin
  actor := app_private.require_active_admin();
  select * into device from public.kiosk_devices where id = p_device_id for update;
  if device.id is null then
    return jsonb_build_object('ok', false, 'error', 'missing_device');
  end if;
  if device.revoked_at is not null then
    return jsonb_build_object('ok', false, 'error', 'device_unavailable');
  end if;
  if device.device_class not in ('admin_android', 'staff_android') or device.bound_profile_id is null then
    return jsonb_build_object('ok', false, 'error', 'replacement_not_allowed');
  end if;
  if p_label is null or length(btrim(p_label)) = 0 then
    return jsonb_build_object('ok', false, 'error', 'label_required');
  end if;
  select * into target from public.profiles where id = device.bound_profile_id for update;
  if target.id is null or target.disabled_at is not null then
    return jsonb_build_object('ok', false, 'error', 'profile_unavailable');
  end if;
  if (device.device_class = 'admin_android' and target.role is distinct from 'admin')
     or (device.device_class = 'staff_android' and target.role is distinct from 'staff') then
    return jsonb_build_object('ok', false, 'error', 'binding_mismatch');
  end if;
  perform public.admin_revoke_device(p_device_id);
  created := public.admin_create_device_registration(device.bound_profile_id, device.device_class, p_label);
  if created ->> 'ok' is distinct from 'true' then
    return jsonb_build_object(
      'ok', false,
      'error', 'replacement_incomplete',
      'revoked_device_id', device.id,
      'detail', created ->> 'error'
    );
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

create or replace function public.admin_list_device_registrations()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform app_private.require_active_admin();
  perform app_private.expire_stale_registrations();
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
      'created_at', requests.created_at,
      'pairing_expires_at', requests.pairing_expires_at,
      'approval_expires_at', requests.approval_expires_at
    ) order by requests.created_at, requests.id)
    from public.device_registration_requests requests
    left join public.profiles profiles on profiles.id = requests.intended_profile_id
  ), '[]'::jsonb);
end;
$$;

create or replace function public.admin_disable_employee(p_profile_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  seen bigint;
  next_epoch integer;
  target_auth uuid;
  actor public.profiles;
begin
  perform app_private.begin_operation();
  actor := app_private.require_active_admin();
  if exists (
    select 1
    from public.attendance_shifts shifts
    join public.employees employees on employees.id = shifts.employee_id
    where employees.profile_id = p_profile_id and shifts.clock_out_at is null
  ) then
    return jsonb_build_object('ok', false, 'error', 'Close the open shift before disabling this account.');
  end if;
  select record_version into seen from public.profiles where id = p_profile_id for update;
  update public.profiles
  set disabled_at = coalesce(disabled_at, pg_catalog.now()),
      credential_epoch = credential_epoch + 1,
      record_version = record_version + 1,
      credentials_changed_at = pg_catalog.now(),
      password_rotation_recorded = false
  where id = p_profile_id
  returning credential_epoch, auth_user_id into next_epoch, target_auth;
  if next_epoch is null then
    return jsonb_build_object('ok', false, 'error', 'missing_profile');
  end if;
  perform app_private.close_ineligible_registrations(null, p_profile_id, actor.id);
  perform app_private.enqueue_employee_snapshot(p_profile_id, seen);
  perform app_private.enqueue_command(
    'credential_epoch_changed',
    jsonb_build_object(
      'representation', 'versioned_patch',
      'payload_version', 1,
      'operation_id', app_private.current_operation(),
      'profile_id', p_profile_id,
      'auth_user_id', target_auth,
      'credential_epoch', next_epoch,
      'record_version', seen + 1,
      'disabled', true
    ),
    seen,
    1
  );
  return jsonb_build_object('ok', true, 'credential_epoch', next_epoch);
end;
$$;

create or replace function public.admin_set_employee_role(p_profile_id uuid, p_role text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_auth uuid;
  seen bigint;
  current_role text;
  actor public.profiles;
begin
  perform app_private.begin_operation();
  actor := app_private.require_active_admin();
  if p_role not in ('admin', 'staff') then
    return jsonb_build_object('ok', false, 'error', 'Choose a role.');
  end if;
  select auth_user_id, record_version, role into target_auth, seen, current_role
  from public.profiles where id = p_profile_id for update;
  if target_auth is null then
    return jsonb_build_object('ok', false, 'error', 'missing_profile');
  end if;
  if target_auth = auth.uid() then
    raise exception 'self_promotion' using errcode = '42501';
  end if;
  update public.profiles set role = p_role, record_version = record_version + 1 where id = p_profile_id;
  if current_role is distinct from p_role then
    perform app_private.bump_profile_credentials(p_profile_id, false);
    perform app_private.close_ineligible_registrations(null, p_profile_id, actor.id);
  end if;
  perform app_private.enqueue_employee_snapshot(p_profile_id, seen);
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.sync_device_access_status()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  device public.kiosk_devices;
  bound public.profiles;
  access_state text;
  reason text;
begin
  if auth.uid() is null or not app_private.session_is_current() then
    raise exception 'device_unauthorized' using errcode = '42501';
  end if;
  select * into device from public.kiosk_devices where auth_user_id = auth.uid();
  if device.id is null then
    raise exception 'device_unauthorized' using errcode = '42501';
  end if;
  if device.bound_profile_id is not null then
    select * into bound from public.profiles where id = device.bound_profile_id;
  end if;
  if device.revoked_at is not null then
    access_state := 'denied';
    reason := 'revoked';
  elsif device.activation_state = 'disabled' then
    access_state := 'denied';
    reason := 'disabled';
  elsif device.activation_state = 'pending' or device.device_class = 'unclassified' then
    access_state := 'pending';
    reason := 'pending';
  elsif bound.id is not null and (bound.disabled_at is not null or bound.credential_epoch is distinct from device.bound_credential_epoch) then
    access_state := 'denied';
    reason := 'credential_stale';
  elsif device.activation_state = 'active' then
    access_state := 'active';
    reason := 'active';
  else
    access_state := 'denied';
    reason := 'unauthorized';
  end if;
  return jsonb_build_object(
    'device_id', device.id,
    'activation_state', device.activation_state,
    'revoked', device.revoked_at is not null,
    'device_class', device.device_class,
    'origin_enabled', false,
    'access', access_state,
    'reason', reason
  );
end;
$$;

create or replace function app_private.has_current_session()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select app_private.session_is_current();
$$;

create or replace function app_private.is_active_device()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select app_private.session_is_current()
     and exists (
       select 1 from public.kiosk_devices
       where auth_user_id = auth.uid()
         and revoked_at is null
         and device_class = 'windows_kiosk'
         and activation_state = 'active'
     );
$$;

drop policy if exists profiles_read on public.profiles;
create policy profiles_read on public.profiles for select to authenticated
  using (
    (app_private.has_current_session() and auth_user_id = auth.uid() and disabled_at is null)
    or app_private.is_active_admin()
  );

drop policy if exists employees_read on public.employees;
create policy employees_read on public.employees for select to authenticated
  using (
    app_private.is_active_admin()
    or (
      app_private.has_current_session()
      and exists (
        select 1 from public.profiles p
        where p.id = profile_id and p.auth_user_id = auth.uid() and p.disabled_at is null
      )
    )
  );

drop policy if exists shifts_read on public.attendance_shifts;
create policy shifts_read on public.attendance_shifts for select to authenticated
  using (
    app_private.is_active_admin()
    or (
      app_private.has_current_session()
      and exists (
        select 1 from public.employees e
        join public.profiles p on p.id = e.profile_id
        where e.id = employee_id and p.auth_user_id = auth.uid() and p.disabled_at is null
      )
    )
  );

drop policy if exists breaks_read on public.attendance_breaks;
create policy breaks_read on public.attendance_breaks for select to authenticated
  using (
    app_private.is_active_admin()
    or (
      app_private.has_current_session()
      and exists (
        select 1
        from public.attendance_shifts s
        join public.employees e on e.id = s.employee_id
        join public.profiles p on p.id = e.profile_id
        where s.id = shift_id and p.auth_user_id = auth.uid() and p.disabled_at is null
      )
    )
  );

drop policy if exists attendance_events_read on public.attendance_events;
create policy attendance_events_read on public.attendance_events for select to authenticated
  using (
    app_private.is_active_admin()
    or (
      app_private.has_current_session()
      and exists (
        select 1 from public.employees e
        join public.profiles p on p.id = e.profile_id
        where e.id = employee_id and p.auth_user_id = auth.uid() and p.disabled_at is null
      )
    )
  );

revoke all on function app_private.close_registration_request(uuid, text, text, uuid) from public, anon, authenticated;
revoke all on function app_private.expire_stale_registrations() from public, anon, authenticated;
revoke all on function app_private.close_ineligible_registrations(uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.admin_cancel_device_registration(uuid) from public, anon;
revoke all on function public.admin_refuse_device_registration(uuid) from public, anon;
grant execute on function public.admin_cancel_device_registration(uuid) to authenticated;
grant execute on function public.admin_refuse_device_registration(uuid) to authenticated;
grant execute on function public.admin_approve_device_registration(uuid, text, uuid) to authenticated;
grant execute on function public.admin_disable_device(uuid) to authenticated;
grant execute on function public.admin_replace_device(uuid, text) to authenticated;
grant execute on function public.admin_list_device_registrations() to authenticated;
grant execute on function public.admin_disable_employee(uuid) to authenticated;
grant execute on function public.admin_set_employee_role(uuid, text) to authenticated;
grant execute on function public.sync_device_access_status() to authenticated;
grant execute on function public.request_device_registration(text) to authenticated;
grant execute on function public.request_own_device_registration(text) to authenticated;
grant execute on function public.admin_create_device_registration(uuid, text, text) to authenticated;
grant execute on function public.claim_device_registration(text) to authenticated;
grant execute on function public.admin_revoke_device(uuid) to authenticated;
revoke all on function app_private.has_current_session() from public, anon;
grant execute on function app_private.has_current_session() to authenticated;
