create table if not exists schema_migrations (
  id text primary key,
  applied_at text not null
);

create table if not exists device_state (
  id integer primary key check (id = 1),
  device_id text not null,
  generation integer not null,
  high_water text,
  clock_hold integer not null default 0,
  last_successful_sync_at text,
  synthetic_note text
);

insert into device_state (id, device_id, generation)
select 1, lower(hex(randomblob(16))), 1
where not exists (select 1 from device_state);

create table if not exists identities (
  id text primary key,
  login_name text not null unique,
  display_name text not null,
  role text not null check (role in ('admin', 'staff')),
  employee_id text not null,
  auth_user_id text,
  credential_epoch integer not null default 1,
  password_salt blob not null,
  password_hash blob not null,
  synthetic integer not null default 0,
  active integer not null default 1,
  lockout_until text
);

create table if not exists sessions (
  token_hash text primary key,
  identity_id text not null references identities (id),
  locked integer not null default 0,
  created_at text not null,
  expires_at text not null
);

create table if not exists auth_failures (
  id integer primary key autoincrement,
  login_name text not null,
  failed_at text not null
);

create table if not exists products (
  id text primary key,
  sku text unique,
  name text not null,
  status text not null,
  base_unit text not null,
  track_stock integer not null default 1,
  selling_price_centavos integer,
  cost_centavos integer,
  barcode text,
  source_label text,
  record_version integer not null default 1,
  category text
);

create table if not exists stock_balances (
  product_id text primary key references products (id),
  quantity integer,
  has_baseline integer not null default 0,
  inventory_revision integer not null default 0
);

create table if not exists stock_batches (
  id text primary key,
  product_id text not null references products (id),
  quantity integer not null,
  expires_on text,
  blocked integer not null default 0
);

create table if not exists stock_movements (
  id text primary key,
  event_id text,
  product_id text not null,
  movement_type text not null,
  quantity integer not null,
  direction text not null,
  note text,
  batch_id text,
  affects_balance integer not null,
  created_at text not null
);

create table if not exists count_submissions (
  id text primary key,
  product_id text not null,
  counted integer not null,
  inventory_revision integer not null,
  status text not null,
  batch_id text,
  movement_id text,
  submitter_id text not null,
  created_at text not null
);

create table if not exists attendance_shifts (
  id text primary key,
  employee_id text not null,
  clock_in text not null,
  clock_out text,
  record_version integer not null default 1
);

create table if not exists attendance_breaks (
  id text primary key,
  shift_id text not null references attendance_shifts (id),
  started_at text not null,
  ended_at text
);

create table if not exists attendance_events (
  id text primary key,
  shift_id text,
  employee_id text not null,
  event_type text not null,
  occurred_at text not null
);

create table if not exists attendance_corrections (
  id text primary key,
  shift_id text not null,
  reason text not null,
  previous_clock_in text not null,
  previous_clock_out text,
  created_at text not null
);

create table if not exists closing_days (
  business_date text primary key,
  day_status text not null,
  sync_status text not null default 'unsynced',
  checklist text not null,
  reopen_reason text
);

create table if not exists restock_items (
  id text primary key,
  label text not null,
  checked integer not null default 0
);

create table if not exists pos_tasks (
  id text primary key,
  product_id text not null,
  status text not null
);

create table if not exists outbox (
  event_id text primary key,
  operation_id text not null,
  device_seq integer not null,
  event_type text not null,
  payload_version integer not null,
  base_version integer,
  payload text not null,
  created_at text not null,
  status text not null default 'pending'
);

create table if not exists operation_results (
  operation_id text primary key,
  actor_id text not null,
  payload_hash text not null,
  result_json text not null
);

create table if not exists inbox (
  id text primary key,
  received_at text not null
);

create table if not exists command_cursors (
  name text primary key,
  cursor text
);

create table if not exists clock_recoveries (
  id text primary key,
  actor_id text not null,
  reason text not null,
  observed_at text not null
);

create table if not exists sku_lease (
  range_start integer not null,
  range_end integer not null,
  next_value integer not null
);
