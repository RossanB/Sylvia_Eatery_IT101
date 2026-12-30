create table if not exists import_jobs (
  id text primary key,
  import_type text not null,
  source_name text not null,
  file_name text not null,
  file_hash text not null unique,
  delimiter text not null,
  status text not null,
  byte_size integer not null,
  row_count integer not null default 0,
  committed_rows integer not null default 0,
  created_at text not null
);

create table if not exists import_rows (
  id text primary key,
  job_id text not null references import_jobs (id),
  row_number integer not null,
  original_cells text not null,
  normalized text not null,
  match_status text not null,
  draft_id text,
  source_key text,
  review_status text not null default 'pending',
  duplicate_note text,
  unique (job_id, row_number)
);

create table if not exists source_mappings (
  id text primary key,
  source_name text not null,
  external_kind text not null,
  external_value text not null,
  product_id text not null,
  unique (source_name, external_kind, external_value)
);

alter table restock_items add column target_quantity integer;
alter table restock_items add column record_version integer not null default 1;
alter table closing_days add column record_version integer not null default 1;

insert into schema_compatibility (id, version) values (1, 9)
on conflict(id) do update set version = 9 where schema_compatibility.version < 9;
