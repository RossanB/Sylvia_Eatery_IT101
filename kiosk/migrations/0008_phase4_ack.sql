alter table device_state add column acknowledged_seq integer not null default 0;
alter table outbox add column cloud_void_confirmed integer not null default 0;
alter table sku_consumed add column generation integer;

update device_state
set acknowledged_seq = case
  when (select count(*) from outbox) = 0 then last_allocated_seq
  else coalesce((select max(device_seq) from outbox where status in ('synced', 'voided')), 0)
end
where id = 1;

insert into schema_compatibility (id, version) values (1, 8)
on conflict(id) do update set version = 8 where schema_compatibility.version < 8;
