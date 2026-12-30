-- Item 6 preliminary Item 5.1 safeguards.
-- Historical migrations stay unchanged. schema_version remains 1.
-- Android origin stays false until the later Item 6 origin migration.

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
      pairing_claimed_at = pg_catalog.now()
  where id = request_row.id;
  perform app_private.write_device_audit(
    'registration_claimed', device.id, request_row.id, request_row.intended_profile_id,
    request_row.intended_profile_id, device.device_class,
    jsonb_build_object('origin', request_row.request_origin)
  );
  return jsonb_build_object('ok', true, 'request_id', request_row.id, 'device_id', device.id, 'status', 'pending');
end;
$$;

create or replace function public.sync_snapshot()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  snapshot jsonb;
begin
  if auth.uid() is null or not app_private.session_is_current() then
    return jsonb_build_object('error', 'device_unauthorized');
  end if;
  select jsonb_build_object(
      'device_id', device.id,
      'generation', device.generation,
      'last_applied_seq', device.last_applied_seq,
      'revoked', device.revoked_at is not null,
      'server_time', pg_catalog.now(),
      'compatibility', jsonb_build_object(
        'schema_version', compat.schema_version,
        'min_payload_version', compat.min_payload_version,
        'max_payload_version', compat.max_payload_version,
        'min_kiosk_version', compat.min_kiosk_version,
        'max_kiosk_version', compat.max_kiosk_version
      ),
      'cursor', coalesce((select max(queued.cursor) from public.sync_commands queued), 0),
      'sku_high_water', coalesce((
        select max(substring(consumed.sku from 5)::integer)
        from public.sku_consumptions consumed
        where consumed.device_id = device.id
      ), 0),
      'products', coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', products.id, 'sku', products.sku, 'name', products.name, 'status', products.status,
          'base_unit', products.base_unit, 'track_stock', products.track_stock,
          'selling_price_centavos', products.selling_price_centavos, 'barcode', products.barcode,
          'source_label', products.source_label, 'record_version', products.record_version,
          'review_note', products.review_note, 'category', categories.name
        ))
        from public.products products
        left join public.categories categories on categories.id = products.category_id
      ), '[]'::jsonb),
      'balances', coalesce((select jsonb_agg(jsonb_build_object(
        'product_id', balances.product_id, 'quantity', balances.quantity,
        'has_baseline', balances.has_baseline, 'inventory_revision', balances.inventory_revision
      )) from public.stock_balances balances), '[]'::jsonb),
      'batches', coalesce((select jsonb_agg(jsonb_build_object(
        'id', batches.id, 'product_id', batches.product_id, 'quantity', batches.quantity,
        'expires_on', batches.expires_on, 'blocked', batches.blocked, 'created_at', batches.received_at
      )) from public.stock_batches batches), '[]'::jsonb),
      'movements', coalesce((select jsonb_agg(jsonb_build_object(
        'id', movements.id, 'event_id', movements.event_id, 'product_id', movements.product_id,
        'movement_type', movements.movement_type, 'quantity', movements.quantity, 'direction', movements.direction,
        'note', movements.note, 'batch_id', movements.batch_id, 'affects_balance', movements.affects_balance,
        'created_at', movements.created_at
      )) from public.stock_movements movements), '[]'::jsonb),
      'reversals', coalesce((select jsonb_agg(jsonb_build_object(
        'original_movement_id', reversals.original_movement_id,
        'reversal_movement_id', reversals.reversal_movement_id,
        'reversal_event_id', reversals.reversal_event_id
      )) from public.stock_reversals reversals), '[]'::jsonb),
      'counts', coalesce((select jsonb_agg(jsonb_build_object(
        'id', submissions.id, 'product_id', submissions.product_id, 'counted', submissions.counted,
        'inventory_revision', submissions.inventory_revision, 'status', submissions.status,
        'batch_id', submissions.batch_id, 'submitter_id', submissions.submitter_profile_id,
        'reviewer_id', submissions.reviewer_profile_id, 'decided_at', submissions.decided_at,
        'origin_event_id', submissions.origin_event_id,
        'movement_id', (
          select movements.id from public.stock_movements movements
          where movements.event_id = submissions.origin_event_id
          order by movements.created_at
          limit 1
        ),
        'created_at', submissions.created_at, 'reason', submissions.decision_reason,
        'confirm_zero', null
      )) from public.count_submissions submissions), '[]'::jsonb),
      'costs', coalesce((select jsonb_agg(jsonb_build_object(
        'product_id', costs.product_id, 'cost_centavos', costs.cost_centavos
      )) from public.product_costs costs), '[]'::jsonb),
      'cost_history', coalesce((select jsonb_agg(jsonb_build_object(
        'id', history.id, 'product_id', history.product_id, 'old_centavos', history.old_centavos,
        'new_centavos', history.new_centavos, 'actor_id', history.actor_profile_id, 'created_at', history.changed_at
      )) from public.cost_history history), '[]'::jsonb),
      'price_history', coalesce((select jsonb_agg(jsonb_build_object(
        'id', history.event_id, 'product_id', history.product_id, 'old_centavos', history.old_centavos,
        'new_centavos', history.new_centavos, 'actor_id', history.actor_profile_id, 'created_at', history.changed_at
      )) from public.price_history history), '[]'::jsonb),
      'shifts', coalesce((select jsonb_agg(jsonb_build_object(
        'id', shifts.id, 'employee_id', shifts.employee_id, 'clock_in', shifts.clock_in_at,
        'clock_out', shifts.clock_out_at, 'record_version', shifts.record_version
      )) from public.attendance_shifts shifts), '[]'::jsonb),
      'breaks', coalesce((select jsonb_agg(jsonb_build_object(
        'id', breaks.id, 'shift_id', breaks.shift_id, 'started_at', breaks.started_at, 'ended_at', breaks.ended_at
      )) from public.attendance_breaks breaks), '[]'::jsonb),
      'attendance_events', coalesce((select jsonb_agg(jsonb_build_object(
        'id', events.id, 'shift_id', events.shift_id, 'employee_id', events.employee_id,
        'event_type', events.event_type, 'occurred_at', events.occurred_at
      )) from public.attendance_events events), '[]'::jsonb),
      'corrections', coalesce((select jsonb_agg(jsonb_build_object(
        'id', audit.id, 'shift_id', audit.shift_id, 'reason', audit.reason,
        'previous_clock_in', audit.original_clock_in, 'previous_clock_out', audit.original_clock_out,
        'created_at', audit.created_at
      )) from public.attendance_audit audit), '[]'::jsonb),
      'employees', coalesce((select jsonb_agg(jsonb_build_object(
        'employee_id', employees.id, 'profile_id', profiles.id, 'display_name', profiles.display_name,
        'role', profiles.role, 'disabled', profiles.disabled_at is not null, 'credential_epoch', profiles.credential_epoch
      )) from public.employees employees join public.profiles profiles on profiles.id = employees.profile_id), '[]'::jsonb),
      'settings', (select jsonb_build_object(
        'session_hours', settings.session_hours, 'missing_clock_out_hours', settings.missing_clock_out_hours,
        'offline_verifier_days', settings.offline_verifier_days
      ) from public.app_settings settings where settings.id = 1),
      'pos_tasks', coalesce((select jsonb_agg(jsonb_build_object(
        'id', tasks.id, 'product_id', tasks.product_id, 'status', tasks.status
      )) from public.pos_update_tasks tasks), '[]'::jsonb),
      'adjustments', coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', requests.id, 'product_id', requests.product_id, 'quantity_delta', requests.quantity_delta,
          'note', requests.note, 'status', requests.status,
          'audience_device_id', case
            when app_private.adjustment_audience_kind(requests.id) = 'targeted'
              then app_private.adjustment_audience_device(requests.id)
            else null
          end
        ))
        from public.adjustment_requests requests
        where app_private.adjustment_snapshot_visible(requests.id, device.id)
      ), '[]'::jsonb),
      'leases', coalesce((select jsonb_agg(jsonb_build_object(
        'id', leases.id, 'device_id', leases.device_id, 'range_start', leases.range_start, 'range_end', leases.range_end,
        'generation', leases.generation, 'synthetic', leases.synthetic
      )) from public.sku_leases leases where leases.device_id = device.id and leases.generation = device.generation), '[]'::jsonb),
      'consumptions', coalesce((select jsonb_agg(jsonb_build_object(
        'sku', consumed.sku, 'product_id', consumed.product_id
      )) from public.sku_consumptions consumed where consumed.device_id = device.id), '[]'::jsonb)
    )
    into snapshot
    from public.kiosk_devices device
    cross join public.app_compatibility compat
    where device.auth_user_id = auth.uid()
      and device.revoked_at is null
      and device.device_class = 'windows_kiosk'
      and device.activation_state = 'active'
      and compat.id = 1;
  return coalesce(snapshot, jsonb_build_object('error', 'device_unauthorized'));
end;
$$;

revoke all on function public.claim_device_registration(text) from public, anon;
grant execute on function public.claim_device_registration(text) to authenticated;
revoke all on function public.sync_snapshot() from public, anon;
grant execute on function public.sync_snapshot() to authenticated;
