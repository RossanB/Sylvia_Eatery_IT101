create table if not exists adjustment_requests (
  id text primary key,
  product_id text not null,
  quantity_delta integer not null,
  note text not null,
  status text not null
);

create table if not exists import_reviews (
  id text primary key,
  payload text not null,
  received_at text not null
);

create table if not exists pending_acks (
  command_id text primary key,
  queued_at text not null
);

alter table reconciliation_audit add column reviewer_id text;
alter table reconciliation_audit add column local_state text;
alter table reconciliation_audit add column cloud_state text;

insert into schema_compatibility (id, version) values (1, 7)
on conflict(id) do update set version = 7 where schema_compatibility.version < 7;
