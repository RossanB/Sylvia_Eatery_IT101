alter table count_submissions add column confirm_zero integer not null default 0;
alter table operation_results add column operation_type text;

alter table sku_lease add column device_id text;
alter table sku_lease add column generation integer;

create table if not exists sku_consumed (
  sku text primary key,
  product_id text not null,
  consumed_at text not null
);

alter table device_state add column bootstrap_completed integer not null default 0;
alter table device_state add column fence_status text not null default 'unknown';
alter table device_state add column security_cursor text not null default '0';
alter table device_state add column database_id text;
alter table device_state add column sync_phase text not null default 'idle';
alter table device_state add column sync_error text;
alter table device_state add column revoked integer not null default 0;

create table if not exists security_commands (
  command_id text primary key,
  applied_at text not null
);

alter table outbox add column attempts integer not null default 0;
alter table outbox add column next_retry_at text;
alter table outbox add column rejection_reason text;
alter table outbox add column payload_hash text;

create table if not exists sync_conflicts (
  id text primary key,
  event_id text,
  command_id text,
  record_id text,
  reason text not null,
  local_value text,
  remote_value text,
  status text not null default 'open',
  created_at text not null
);

create table if not exists reconciliation_audit (
  id text primary key,
  event_id text,
  sequence integer,
  rejected_payload text,
  replacement_payload text,
  reason text not null,
  created_at text not null
);

insert into schema_compatibility (id, version) values (1, 6)
on conflict(id) do update set version = 6 where schema_compatibility.version < 6;
