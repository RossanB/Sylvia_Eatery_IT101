create table if not exists recovery_holds (
  event_id text primary key,
  generation integer not null,
  event_type text not null,
  product_id text,
  employee_id text,
  reason text not null,
  created_at text not null
);

create table if not exists recovery_reconciliations (
  event_id text primary key,
  generation integer not null,
  outcome text not null,
  action text not null,
  created_at text not null
);

insert into schema_compatibility (id, version) values (1, 15)
on conflict(id) do update set version = 15 where schema_compatibility.version < 15;
