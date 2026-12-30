-- Phase 2 schema. Money is integer centavos. Quantity is integer base units.
-- Null means unknown. Clients cannot write stock balances; a trigger enforces that.
-- Auth passwords are not stored in these tables.

create extension if not exists pgcrypto with schema extensions;

create schema if not exists app_private;

revoke all on schema app_private from public, anon, authenticated;

create table public.locations (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  is_default boolean not null default false,
  created_at timestamptz not null default pg_catalog.now()
);

create unique index locations_one_default on public.locations (is_default) where is_default;

create table public.profiles (
  id uuid primary key default gen_random_uuid(),
  auth_user_id uuid not null unique references auth.users (id) on delete restrict,
  role text not null check (role in ('admin', 'staff')),
  display_name text not null check (length(btrim(display_name)) > 0),
  disabled_at timestamptz,
  credential_epoch integer not null default 1 check (credential_epoch >= 1),
  record_version bigint not null default 1 check (record_version >= 1),
  created_at timestamptz not null default pg_catalog.now()
);

create table public.employees (
  id uuid primary key default gen_random_uuid(),
  profile_id uuid not null unique references public.profiles (id) on delete restrict,
  created_at timestamptz not null default pg_catalog.now()
);

create table public.kiosk_devices (
  id uuid primary key default gen_random_uuid(),
  auth_user_id uuid not null unique references auth.users (id) on delete restrict,
  label text not null,
  revoked_at timestamptz,
  generation integer not null default 1 check (generation >= 1),
  last_applied_seq bigint not null default 0 check (last_applied_seq >= 0),
  created_at timestamptz not null default pg_catalog.now()
);

create table public.app_settings (
  id integer primary key check (id = 1),
  session_hours integer not null default 16 check (session_hours > 0),
  missing_clock_out_hours integer not null default 16 check (missing_clock_out_hours > 0),
  expiry_warning_days integer not null default 7 check (expiry_warning_days >= 0),
  offline_verifier_days integer not null default 7 check (offline_verifier_days > 0)
);

create table public.app_compatibility (
  id integer primary key check (id = 1),
  schema_version integer not null check (schema_version > 0),
  min_kiosk_version text not null,
  max_kiosk_version text not null,
  min_payload_version integer not null check (min_payload_version > 0),
  max_payload_version integer not null check (max_payload_version >= min_payload_version)
);

create table public.categories (
  id uuid primary key default gen_random_uuid(),
  name text not null unique
);

create table public.suppliers (
  id uuid primary key default gen_random_uuid(),
  name text not null
);

create sequence public.sku_seq as bigint start with 1 increment by 1 minvalue 1 maxvalue 99999;

create table public.products (
  id uuid primary key default gen_random_uuid(),
  sku text,
  status text not null check (status in ('draft', 'active', 'archived')),
  source_label text,
  name text not null check (length(btrim(name)) > 0),
  category_id uuid references public.categories (id),
  supplier_id uuid references public.suppliers (id),
  selling_price_centavos bigint,
  base_unit text not null check (base_unit in ('piece', 'gram', 'milliliter')),
  barcode text,
  track_stock boolean not null default true,
  record_version bigint not null default 1 check (record_version >= 1),
  review_note text,
  photo_path text,
  location_id uuid not null references public.locations (id),
  created_at timestamptz not null default pg_catalog.now(),
  updated_at timestamptz not null default pg_catalog.now(),
  constraint products_sku_format check (sku is null or sku ~ '^SYL-[0-9]{5}$'),
  constraint products_price_bounds check (
    selling_price_centavos is null
    or (selling_price_centavos >= 0 and selling_price_centavos < 10000000000)
  ),
  constraint products_draft_keeps_unknowns check (
    status <> 'draft'
    or (sku is null and selling_price_centavos is null and barcode is null)
  )
);

create unique index products_sku_unique on public.products (sku) where sku is not null;
create unique index products_barcode_unique on public.products (barcode) where barcode is not null;

create table public.product_aliases (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products (id) on delete restrict,
  alias text not null
);

create table public.product_units (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products (id) on delete restrict,
  label text not null,
  factor integer not null check (factor > 0)
);

create table public.price_history (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products (id) on delete restrict,
  event_id uuid not null unique,
  old_centavos bigint,
  new_centavos bigint,
  actor_profile_id uuid references public.profiles (id),
  changed_at timestamptz not null default pg_catalog.now(),
  constraint price_history_bounds check (
    (old_centavos is null or (old_centavos >= 0 and old_centavos < 10000000000))
    and (new_centavos is null or (new_centavos >= 0 and new_centavos < 10000000000))
  )
);

create table public.pos_update_tasks (
  id uuid primary key,
  product_id uuid not null references public.products (id) on delete restrict,
  price_event_id uuid not null unique references public.price_history (event_id) on delete restrict,
  status text not null default 'open' check (status in ('open', 'done')),
  created_at timestamptz not null default pg_catalog.now(),
  done_at timestamptz
);

create table public.stock_balances (
  product_id uuid primary key references public.products (id) on delete restrict,
  quantity bigint,
  inventory_revision bigint not null default 0 check (inventory_revision >= 0),
  has_baseline boolean not null default false,
  constraint stock_quantity_bounds check (
    quantity is null or (quantity >= 0 and quantity < 1000000000)
  ),
  constraint stock_unknown_before_baseline check (has_baseline or quantity is null)
);

create table public.stock_batches (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products (id) on delete restrict,
  quantity bigint not null check (quantity >= 0 and quantity < 1000000000),
  received_at timestamptz not null default pg_catalog.now(),
  expires_on date,
  blocked boolean not null default false
);

create table public.product_costs (
  product_id uuid primary key references public.products (id) on delete restrict,
  cost_centavos bigint,
  updated_at timestamptz not null default pg_catalog.now(),
  constraint product_cost_bounds check (
    cost_centavos is null or (cost_centavos >= 0 and cost_centavos < 10000000000)
  )
);

create table public.cost_history (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products (id) on delete restrict,
  old_centavos bigint,
  new_centavos bigint,
  actor_profile_id uuid references public.profiles (id),
  changed_at timestamptz not null default pg_catalog.now(),
  constraint cost_history_bounds check (
    (old_centavos is null or (old_centavos >= 0 and old_centavos < 10000000000))
    and (new_centavos is null or (new_centavos >= 0 and new_centavos < 10000000000))
  )
);

create table public.batch_costs (
  batch_id uuid primary key references public.stock_batches (id) on delete restrict,
  cost_centavos bigint,
  constraint batch_cost_bounds check (
    cost_centavos is null or (cost_centavos >= 0 and cost_centavos < 10000000000)
  )
);

create table public.stock_movements (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products (id) on delete restrict,
  event_id uuid not null,
  movement_type text not null,
  quantity bigint not null check (quantity >= 0 and quantity < 1000000000),
  direction text not null check (direction in ('in', 'out', 'set', 'note')),
  note text,
  batch_id uuid references public.stock_batches (id),
  affects_balance boolean not null,
  created_at timestamptz not null default pg_catalog.now()
);

create table public.count_submissions (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products (id) on delete restrict,
  counted bigint not null check (counted >= 0 and counted < 1000000000),
  inventory_revision bigint not null,
  status text not null check (status in ('pending', 'approved', 'rejected', 'stale')),
  batch_id uuid references public.stock_batches (id),
  created_at timestamptz not null default pg_catalog.now()
);

create table public.adjustment_requests (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products (id) on delete restrict,
  quantity_delta bigint not null,
  note text not null,
  status text not null check (status in ('waiting', 'accepted', 'rejected')),
  created_at timestamptz not null default pg_catalog.now()
);

create table public.applied_events (
  event_id uuid primary key,
  device_id uuid not null references public.kiosk_devices (id) on delete restrict,
  generation integer not null check (generation >= 1),
  device_seq bigint not null check (device_seq >= 1),
  event_type text not null,
  payload_hash text not null,
  result text not null default 'applied' check (result = 'applied'),
  applied_at timestamptz not null default pg_catalog.now(),
  unique (device_id, generation, device_seq)
);

create table public.attendance_shifts (
  id uuid primary key default gen_random_uuid(),
  employee_id uuid not null references public.employees (id) on delete restrict,
  clock_in_at timestamptz not null,
  clock_out_at timestamptz,
  check (clock_out_at is null or clock_out_at >= clock_in_at)
);

create unique index attendance_one_open_shift
  on public.attendance_shifts (employee_id)
  where clock_out_at is null;

create table public.attendance_breaks (
  id uuid primary key default gen_random_uuid(),
  shift_id uuid not null references public.attendance_shifts (id) on delete restrict,
  started_at timestamptz not null,
  ended_at timestamptz,
  check (ended_at is null or ended_at >= started_at)
);

create unique index attendance_one_open_break
  on public.attendance_breaks (shift_id)
  where ended_at is null;

create table public.attendance_events (
  id uuid primary key,
  employee_id uuid not null references public.employees (id) on delete restrict,
  shift_id uuid references public.attendance_shifts (id),
  event_type text not null check (event_type in (
    'attendance_clock_in', 'attendance_clock_out', 'attendance_break_start', 'attendance_break_end'
  )),
  occurred_at timestamptz not null,
  device_id uuid not null references public.kiosk_devices (id)
);

create table public.attendance_audit (
  id uuid primary key default gen_random_uuid(),
  shift_id uuid not null references public.attendance_shifts (id) on delete restrict,
  original_clock_in timestamptz not null,
  original_clock_out timestamptz,
  corrected_clock_in timestamptz not null,
  corrected_clock_out timestamptz,
  reason text not null,
  actor_profile_id uuid not null references public.profiles (id),
  created_at timestamptz not null default pg_catalog.now(),
  check (corrected_clock_out is null or corrected_clock_out >= corrected_clock_in)
);

create table public.import_jobs (
  id uuid primary key,
  source_name text,
  file_hash text unique,
  status text not null default 'staged',
  created_at timestamptz not null default pg_catalog.now()
);

create table public.import_rows (
  id uuid primary key,
  job_id uuid references public.import_jobs (id) on delete restrict,
  row_number integer not null check (row_number > 0),
  raw jsonb not null,
  review_status text not null default 'pending'
);

create table public.import_templates (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  mapping jsonb not null,
  created_at timestamptz not null default pg_catalog.now()
);

create table public.closing_days (
  business_date date primary key,
  day_status text not null check (day_status in ('open', 'closed')),
  sync_status text not null default 'unsynced' check (sync_status in ('unsynced', 'synced')),
  checklist jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default pg_catalog.now()
);

create table public.restock_lines (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null unique references public.products (id) on delete restrict,
  target_quantity bigint,
  purchased boolean not null default false,
  updated_at timestamptz not null default pg_catalog.now()
);

create table public.sync_command_counter (
  id integer primary key check (id = 1),
  next_cursor bigint not null default 1 check (next_cursor >= 1)
);

create table public.sync_commands (
  id uuid primary key default gen_random_uuid(),
  cursor bigint not null unique check (cursor >= 1),
  command_type text not null,
  payload jsonb not null,
  base_version bigint,
  created_at timestamptz not null default pg_catalog.now()
);

create table public.sync_command_receipts (
  device_id uuid not null references public.kiosk_devices (id) on delete restrict,
  command_id uuid not null references public.sync_commands (id) on delete restrict,
  acked_at timestamptz not null default pg_catalog.now(),
  primary key (device_id, command_id)
);

create table public.sequence_voids (
  id uuid primary key default gen_random_uuid(),
  device_id uuid not null references public.kiosk_devices (id) on delete restrict,
  generation integer not null,
  device_seq bigint not null check (device_seq >= 1),
  rejected_event_id uuid not null,
  reason text not null,
  actor_profile_id uuid not null references public.profiles (id),
  created_at timestamptz not null default pg_catalog.now(),
  unique (device_id, generation, device_seq)
);

create table public.sync_rejections (
  device_id uuid not null references public.kiosk_devices (id) on delete restrict,
  generation integer not null,
  device_seq bigint not null check (device_seq >= 1),
  event_id uuid not null,
  payload_hash text not null,
  reason text not null,
  created_at timestamptz not null default pg_catalog.now(),
  primary key (device_id, generation, device_seq)
);

create index stock_batches_product_idx on public.stock_batches (product_id, expires_on, received_at);
create index stock_movements_product_idx on public.stock_movements (product_id, created_at);
create index attendance_shifts_employee_idx on public.attendance_shifts (employee_id, clock_in_at);
create index sync_commands_cursor_idx on public.sync_commands (cursor);

-- Direct writes to authoritative stock are rejected unless the apply function sets this flag
-- for the current transaction.
create function app_private.assert_stock_writer()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if coalesce(pg_catalog.current_setting('app.stock_write', true), '') is distinct from 'on' then
    raise exception 'direct_stock_write' using errcode = '42501';
  end if;
  return coalesce(new, old);
end;
$$;

create trigger stock_balances_writer
  before insert or update or delete on public.stock_balances
  for each row execute function app_private.assert_stock_writer();

create trigger stock_batches_writer
  before insert or update or delete on public.stock_batches
  for each row execute function app_private.assert_stock_writer();

create function app_private.refuse_mutation()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'append_only' using errcode = '42501';
end;
$$;

create trigger price_history_append_only
  before update or delete on public.price_history
  for each row execute function app_private.refuse_mutation();

create trigger cost_history_append_only
  before update or delete on public.cost_history
  for each row execute function app_private.refuse_mutation();

create trigger stock_movements_append_only
  before update or delete on public.stock_movements
  for each row execute function app_private.refuse_mutation();

create trigger applied_events_append_only
  before update or delete on public.applied_events
  for each row execute function app_private.refuse_mutation();

create trigger attendance_events_append_only
  before update or delete on public.attendance_events
  for each row execute function app_private.refuse_mutation();

create trigger attendance_audit_append_only
  before update or delete on public.attendance_audit
  for each row execute function app_private.refuse_mutation();

create function app_private.refuse_product_delete()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'archive_instead' using errcode = '42501';
end;
$$;

create trigger products_no_delete
  before delete on public.products
  for each row execute function app_private.refuse_product_delete();

-- After a baseline, on-hand equals the sum of batch quantities. Deferred so one
-- transaction can update the balance and the batches together.
create function app_private.assert_balance_matches_batches()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  pid uuid;
  baseline boolean;
  on_hand bigint;
  batch_sum bigint;
begin
  pid := coalesce(new.product_id, old.product_id);
  if pid is null and tg_table_name = 'stock_balances' then
    pid := coalesce(new.product_id, old.product_id);
  end if;
  select has_baseline, quantity into baseline, on_hand
  from public.stock_balances
  where product_id = pid;
  if coalesce(baseline, false) then
    select coalesce(sum(quantity), 0) into batch_sum
    from public.stock_batches
    where product_id = pid;
    if on_hand is distinct from batch_sum then
      raise exception 'balance_batch_mismatch' using errcode = '23514';
    end if;
  end if;
  return null;
end;
$$;

create constraint trigger stock_batches_match_balance
  after insert or update or delete on public.stock_batches
  deferrable initially deferred
  for each row execute function app_private.assert_balance_matches_batches();

create constraint trigger stock_balances_match_batches
  after insert or update or delete on public.stock_balances
  deferrable initially deferred
  for each row execute function app_private.assert_balance_matches_batches();

-- Cursor allocation locks this row until commit, so a later cursor cannot be
-- visible while an earlier one is still uncommitted.
create function app_private.enqueue_command(p_type text, p_payload jsonb, p_base_version bigint)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  allocated bigint;
  command_id uuid := gen_random_uuid();
begin
  update public.sync_command_counter
  set next_cursor = next_cursor + 1
  where id = 1
  returning next_cursor - 1 into allocated;
  if allocated is null then
    raise exception 'command_counter_missing' using errcode = '55000';
  end if;
  insert into public.sync_commands (id, cursor, command_type, payload, base_version)
  values (command_id, allocated, p_type, p_payload, p_base_version);
  return command_id;
end;
$$;

create function app_private.next_sku()
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  n bigint;
begin
  n := pg_catalog.nextval('public.sku_seq');
  return 'SYL-' || pg_catalog.lpad(n::text, 5, '0');
end;
$$;

create function app_private.category_for(p_name text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  cid uuid;
  cleaned text := nullif(btrim(coalesce(p_name, '')), '');
begin
  if cleaned is null then
    return null;
  end if;
  select id into cid from public.categories where lower(name) = lower(cleaned);
  if cid is null then
    insert into public.categories (name) values (cleaned) returning id into cid;
  end if;
  return cid;
end;
$$;

revoke all on all functions in schema app_private from public, anon, authenticated;
