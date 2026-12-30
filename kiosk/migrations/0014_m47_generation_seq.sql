alter table outbox add column generation integer not null default 1;

update outbox
set generation = coalesce(json_extract(payload, '$.generation'), 1);

drop index if exists outbox_device_seq;
create unique index if not exists outbox_generation_seq on outbox (generation, device_seq);

insert into schema_compatibility (id, version) values (1, 14)
on conflict(id) do update set version = 14 where schema_compatibility.version < 14;
