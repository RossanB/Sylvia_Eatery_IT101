alter table import_rows add column transaction_key text;
alter table import_jobs add column source_state text not null default 'present';
alter table device_state add column import_identity_complete integer not null default 1;

update import_rows
set review_status = case review_status
  when 'approve' then 'approved'
  when 'link' then 'linked'
  when 'reject' then 'rejected'
  else review_status
end
where review_status in ('approve', 'link', 'reject');

insert into schema_compatibility (id, version) values (1, 11)
on conflict(id) do update set version = 11 where schema_compatibility.version < 11;
