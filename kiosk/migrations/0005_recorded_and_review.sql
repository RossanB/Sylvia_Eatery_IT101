alter table products add column review_note text;
alter table count_submissions add column recorded_quantity integer;

insert into schema_compatibility (id, version) values (1, 5)
on conflict(id) do update set version = 5 where schema_compatibility.version < 5;
