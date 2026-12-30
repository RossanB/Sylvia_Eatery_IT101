create table if not exists recovery_hold_products (
  event_id text not null,
  product_id text not null,
  primary key (event_id, product_id)
);

create table if not exists recovery_hold_employees (
  event_id text not null,
  employee_id text not null,
  primary key (event_id, employee_id)
);

alter table recovery_holds add column stock_unresolved integer not null default 0;
alter table recovery_holds add column attendance_unresolved integer not null default 0;

insert into recovery_hold_products (event_id, product_id)
select event_id, product_id from recovery_holds
where product_id is not null and product_id <> ''
on conflict(event_id, product_id) do nothing;

insert into recovery_hold_employees (event_id, employee_id)
select event_id, employee_id from recovery_holds
where employee_id is not null and employee_id <> ''
on conflict(event_id, employee_id) do nothing;

insert into recovery_hold_products (event_id, product_id)
select holds.event_id, movements.product_id
from recovery_holds holds
join stock_movements movements on movements.event_id = holds.event_id
where movements.product_id is not null and movements.product_id <> ''
on conflict(event_id, product_id) do nothing;

insert into recovery_hold_employees (event_id, employee_id)
select holds.event_id, events.employee_id
from recovery_holds holds
join attendance_events events on events.id = holds.event_id
where events.employee_id is not null and events.employee_id <> ''
on conflict(event_id, employee_id) do nothing;

insert into recovery_hold_employees (event_id, employee_id)
select holds.event_id, shifts.employee_id
from recovery_holds holds
join attendance_events events on events.id = holds.event_id
join attendance_shifts shifts on shifts.id = events.shift_id
where shifts.employee_id is not null and shifts.employee_id <> ''
on conflict(event_id, employee_id) do nothing;

insert into schema_compatibility (id, version) values (1, 16)
on conflict(id) do update set version = 16 where schema_compatibility.version < 16;
