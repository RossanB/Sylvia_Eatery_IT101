create table if not exists draft_identity_evidence (
  id text primary key,
  draft_id text not null,
  job_id text,
  row_id text,
  source_name text not null,
  kind text not null,
  value text not null,
  status text not null
);

create index if not exists draft_identity_evidence_draft on draft_identity_evidence (draft_id, status);
create index if not exists draft_identity_evidence_job on draft_identity_evidence (job_id, status);

update device_state
set import_identity_complete = 0
where id = 1
  and (bootstrap_completed = 1 or database_id is not null);

insert into schema_compatibility (id, version) values (1, 12)
on conflict(id) do update set version = 12 where schema_compatibility.version < 12;
