create table if not exists schema_compatibility (
  id integer primary key check (id = 1),
  version integer not null
);

insert into schema_compatibility (id, version) values (1, 3)
on conflict(id) do update set version = 3 where schema_compatibility.version < 3;

create unique index if not exists outbox_device_seq on outbox (device_seq);
create index if not exists product_aliases_product on product_aliases (product_id);
create index if not exists price_history_product on price_history (product_id);
create index if not exists cost_history_product on cost_history (product_id);
create index if not exists attendance_events_employee on attendance_events (employee_id, occurred_at);

create trigger if not exists product_costs_guard
before insert on product_costs
begin
  select case
    when new.cost_centavos is not null and (typeof(new.cost_centavos) != 'integer' or new.cost_centavos < 0 or new.cost_centavos >= 10000000000)
    then raise(abort, 'invalid_money')
  end;
end;

create trigger if not exists stock_movements_guard
before insert on stock_movements
begin
  select case
    when typeof(new.quantity) != 'integer' or new.quantity < 0 or new.quantity >= 1000000000
    then raise(abort, 'invalid_quantity')
  end;
end;
