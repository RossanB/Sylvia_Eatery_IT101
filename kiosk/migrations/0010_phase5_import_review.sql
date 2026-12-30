alter table import_rows add column record_version integer not null default 1;

create table if not exists command_refusals (
  command_id text primary key,
  reason text not null,
  reviewer_id text not null,
  cloud_status text,
  cloud_version integer,
  cloud_target text,
  created_at text not null
);

insert into schema_compatibility (id, version) values (1, 10)
on conflict(id) do update set version = 10 where schema_compatibility.version < 10;
