-- Item 6 administrator low-stock facts. Historical migrations stay unchanged.
-- Restocking workflow stays later work. This only reports an existing target.

create or replace function public.sync_admin_android_dataset()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  device public.kiosk_devices;
begin
  device := app_private.require_android_device('admin_android');
  return jsonb_build_object(
    'device_id', device.id,
    'generation', device.generation,
    'last_applied_seq', device.last_applied_seq,
    'dataset', 'admin_android',
    'bound_profile_id', device.bound_profile_id,
    'origin_enabled', device.origin_enabled,
    'server_time', pg_catalog.now(),
    'products', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', products.id, 'sku', products.sku, 'name', products.name, 'status', products.status,
        'base_unit', products.base_unit, 'track_stock', products.track_stock,
        'selling_price_centavos', products.selling_price_centavos,
        'barcode', products.barcode, 'record_version', products.record_version,
        'review_note', products.review_note, 'source_label', products.source_label,
        'category', categories.name
      ) order by products.name, products.id)
      from public.products products
      left join public.categories categories on categories.id = products.category_id
    ), '[]'::jsonb),
    'balances', coalesce((
      select jsonb_agg(jsonb_build_object(
        'product_id', balances.product_id, 'quantity', balances.quantity,
        'has_baseline', balances.has_baseline, 'inventory_revision', balances.inventory_revision
      ))
      from public.stock_balances balances
    ), '[]'::jsonb),
    'batches', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', batches.id, 'product_id', batches.product_id, 'quantity', batches.quantity,
        'expires_on', batches.expires_on, 'blocked', batches.blocked, 'created_at', batches.received_at
      ))
      from public.stock_batches batches
    ), '[]'::jsonb),
    'movements', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', movements.id, 'event_id', movements.event_id, 'product_id', movements.product_id,
        'movement_type', movements.movement_type, 'quantity', movements.quantity, 'direction', movements.direction,
        'note', movements.note, 'batch_id', movements.batch_id, 'affects_balance', movements.affects_balance,
        'created_at', movements.created_at
      ) order by movements.created_at desc)
      from public.stock_movements movements
    ), '[]'::jsonb),
    'counts', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', submissions.id, 'product_id', submissions.product_id, 'counted', submissions.counted,
        'inventory_revision', submissions.inventory_revision, 'status', submissions.status,
        'created_at', submissions.created_at
      ))
      from public.count_submissions submissions
    ), '[]'::jsonb),
    'costs', coalesce((
      select jsonb_agg(jsonb_build_object(
        'product_id', costs.product_id, 'cost_centavos', costs.cost_centavos
      ))
      from public.product_costs costs
    ), '[]'::jsonb),
    'aliases', coalesce((
      select jsonb_agg(jsonb_build_object('product_id', aliases.product_id, 'alias', aliases.alias))
      from public.product_aliases aliases
    ), '[]'::jsonb),
    'units', coalesce((
      select jsonb_agg(jsonb_build_object(
        'product_id', units.product_id, 'label', units.label, 'factor', units.factor
      ))
      from public.product_units units
    ), '[]'::jsonb),
    'restock', coalesce((
      select jsonb_agg(jsonb_build_object(
        'product_id', lines.product_id, 'target_quantity', lines.target_quantity
      ))
      from public.restock_lines lines
    ), '[]'::jsonb),
    'suppliers', coalesce((
      select jsonb_agg(jsonb_build_object('id', suppliers.id, 'name', suppliers.name) order by suppliers.name)
      from public.suppliers suppliers
    ), '[]'::jsonb),
    'employees', coalesce((
      select jsonb_agg(jsonb_build_object(
        'employee_id', employees.id, 'profile_id', profiles.id, 'display_name', profiles.display_name,
        'role', profiles.role, 'disabled', profiles.disabled_at is not null
      ) order by profiles.display_name)
      from public.employees employees
      join public.profiles profiles on profiles.id = employees.profile_id
    ), '[]'::jsonb),
    'conflicts', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', conflicts.id, 'device_id', conflicts.device_id, 'status', conflicts.status,
        'reason', conflicts.reason, 'event_id', conflicts.event_id
      ))
      from public.stock_conflicts conflicts
    ), '[]'::jsonb),
    'devices', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', devices.id,
        'label', devices.label,
        'device_class', devices.device_class,
        'activation_state', devices.activation_state,
        'origin_enabled', devices.origin_enabled,
        'bound_profile_id', devices.bound_profile_id,
        'generation', devices.generation,
        'revoked', devices.revoked_at is not null
      ) order by devices.created_at, devices.id)
      from public.kiosk_devices devices
    ), '[]'::jsonb)
  );
end;
$$;
