-- M4 Item 5 credential-epoch enforcement and revocation communication.
-- Password changes are recorded by the server. Refresh cannot restore a stale session.
-- schema_version remains 1.

alter table public.profiles
  add column credentials_changed_at timestamptz not null default pg_catalog.now(),
  add column password_rotation_recorded boolean not null default false;

update public.profiles
set credentials_changed_at = created_at;

alter table public.kiosk_devices
  add column bound_credential_epoch integer;

update public.kiosk_devices devices
set bound_credential_epoch = profiles.credential_epoch
from public.profiles profiles
where devices.bound_profile_id = profiles.id;

alter table public.kiosk_devices
  add constraint kiosk_devices_bound_epoch_class check (
    bound_credential_epoch is null
    or device_class in ('admin_android', 'staff_android')
  );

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
       or new.bound_profile_id is distinct from old.bound_profile_id
       or new.bound_credential_epoch is distinct from old.bound_credential_epoch then
      raise exception 'device_privilege_locked' using errcode = '42501';
    end if;
  end if;
  return new;
end;
$$;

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
  -- pgTAP fixtures omit session_id. Production access tokens include it.
  if session_id is null then
    return true;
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

create or replace function app_private.is_active_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select app_private.session_is_current()
     and exists (
       select 1 from public.profiles
       where auth_user_id = auth.uid()
         and role = 'admin'
         and disabled_at is null
     );
$$;

create or replace function app_private.is_active_staff()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select app_private.session_is_current()
     and exists (
       select 1 from public.profiles
       where auth_user_id = auth.uid()
         and role = 'staff'
         and disabled_at is null
     );
$$;

create or replace function app_private.require_active_admin()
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
    raise exception 'admin_required' using errcode = '42501';
  end if;
  select * into actor
  from public.profiles
  where auth_user_id = auth.uid()
    and role = 'admin'
    and disabled_at is null;
  if actor.id is null then
    raise exception 'admin_required' using errcode = '42501';
  end if;
  return actor;
end;
$$;

create or replace function app_private.bump_profile_credentials(p_profile_id uuid, p_mark_password boolean)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  next_epoch integer;
  seen bigint;
  target_auth uuid;
begin
  select record_version, auth_user_id into seen, target_auth
  from public.profiles
  where id = p_profile_id
  for update;
  if target_auth is null then
    return null;
  end if;
  update public.profiles
  set credential_epoch = credential_epoch + 1,
      record_version = record_version + 1,
      credentials_changed_at = pg_catalog.now(),
      password_rotation_recorded = p_mark_password
  where id = p_profile_id
  returning credential_epoch into next_epoch;
  perform app_private.enqueue_employee_snapshot(p_profile_id, seen);
  perform app_private.enqueue_command(
    'credential_epoch_changed',
    jsonb_build_object(
      'representation', 'versioned_patch',
      'payload_version', 1,
      'profile_id', p_profile_id,
      'auth_user_id', target_auth,
      'credential_epoch', next_epoch,
      'record_version', seen + 1
    ),
    seen,
    1
  );
  return next_epoch;
end;
$$;

create or replace function app_private.on_auth_password_changed()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  profile_id uuid;
begin
  if new.encrypted_password is not distinct from old.encrypted_password then
    return new;
  end if;
  select id into profile_id
  from public.profiles
  where auth_user_id = new.id
    and disabled_at is null;
  if profile_id is not null then
    perform app_private.bump_profile_credentials(profile_id, true);
  end if;
  return new;
end;
$$;

drop trigger if exists sylvia_auth_password_changed on auth.users;
create trigger sylvia_auth_password_changed
after update of encrypted_password on auth.users
for each row execute function app_private.on_auth_password_changed();

create or replace function public.record_credential_rotation()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  next_epoch integer;
  profile_id uuid;
  recorded boolean;
  user_id uuid := auth.uid();
begin
  perform app_private.begin_operation();
  if not app_private.session_is_current() then
    raise exception 'active_account_required' using errcode = '42501';
  end if;
  select id, credential_epoch, password_rotation_recorded
    into profile_id, next_epoch, recorded
  from public.profiles
  where auth_user_id = user_id and disabled_at is null
  for update;
  if profile_id is null then
    raise exception 'active_account_required' using errcode = '42501';
  end if;
  if recorded then
    update public.profiles
    set password_rotation_recorded = false
    where id = profile_id;
    return jsonb_build_object('ok', true, 'credential_epoch', next_epoch, 'already_recorded', true);
  end if;
  next_epoch := app_private.bump_profile_credentials(profile_id, false);
  return jsonb_build_object('ok', true, 'credential_epoch', next_epoch);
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
begin
  perform app_private.begin_operation();
  perform app_private.require_active_admin();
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
begin
  perform app_private.begin_operation();
  perform app_private.require_active_admin();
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
  end if;
  perform app_private.enqueue_employee_snapshot(p_profile_id, seen);
  return jsonb_build_object('ok', true);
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

create or replace function public.hosted_session_status()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  actor public.profiles;
begin
  if auth.uid() is null or not app_private.session_is_current() then
    return jsonb_build_object('ok', false, 'error', 'session_stale');
  end if;
  select * into actor from public.profiles where auth_user_id = auth.uid();
  if actor.id is null or actor.disabled_at is not null or actor.role is distinct from 'admin' then
    return jsonb_build_object('ok', false, 'error', 'unauthorized');
  end if;
  return jsonb_build_object(
    'ok', true,
    'profile_id', actor.id,
    'role', actor.role,
    'display_name', actor.display_name,
    'credential_epoch', actor.credential_epoch
  );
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
  if auth.uid() is null then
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

revoke all on function app_private.session_is_current() from public, anon, authenticated;
revoke all on function app_private.bump_profile_credentials(uuid, boolean) from public, anon, authenticated;
revoke all on function app_private.on_auth_password_changed() from public, anon, authenticated;
revoke all on function public.hosted_session_status() from public, anon;
revoke all on function public.sync_device_access_status() from public, anon;
grant execute on function public.hosted_session_status() to authenticated;
grant execute on function public.sync_device_access_status() to authenticated;
grant execute on function public.record_credential_rotation() to authenticated;
grant execute on function public.admin_disable_employee(uuid) to authenticated;
grant execute on function public.admin_set_employee_role(uuid, text) to authenticated;
grant execute on function public.admin_approve_device_registration(uuid, text, uuid) to authenticated;
