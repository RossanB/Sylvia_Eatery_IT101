alter table device_state add column last_allocated_seq integer not null default 0;
update device_state
set last_allocated_seq = coalesce((select max(device_seq) from outbox), 0)
where id = 1;

alter table sessions add column credential_epoch integer not null default 1;

create table if not exists offline_verifiers (
  identity_id text primary key references identities (id),
  credential_epoch integer not null,
  verifier_expires_at text,
  fixture_at text,
  synthetic integer not null default 0 check (synthetic in (0, 1))
);

insert into offline_verifiers (identity_id, credential_epoch, verifier_expires_at, fixture_at, synthetic)
select identities.id, identities.credential_epoch, null, null, identities.synthetic
from identities
where not exists (select 1 from offline_verifiers where identity_id = identities.id);

create table if not exists product_aliases (
  id text primary key,
  product_id text not null references products (id),
  alias text not null
);

create table if not exists product_units (
  product_id text primary key references products (id),
  base_unit text not null,
  pack_factor integer not null check (pack_factor > 0)
);

create table if not exists price_history (
  id text primary key,
  product_id text not null references products (id),
  old_centavos integer,
  new_centavos integer,
  actor_id text not null,
  created_at text not null
);

create table if not exists product_costs (
  product_id text primary key references products (id),
  cost_centavos integer
);

create table if not exists cost_history (
  id text primary key,
  product_id text not null references products (id),
  old_centavos integer,
  new_centavos integer,
  actor_id text not null,
  created_at text not null
);

create table if not exists stock_reversals (
  original_movement_id text primary key references stock_movements (id),
  reversal_movement_id text not null unique references stock_movements (id),
  reversal_event_id text not null
);

alter table stock_batches add column created_at text not null default '';
alter table count_submissions add column reviewer_id text;
alter table count_submissions add column decided_at text;
alter table count_submissions add column reason text;
alter table count_submissions add column origin_event_id text;

create table if not exists integrity_reports (
  id integer primary key autoincrement,
  subject text not null,
  detail text not null,
  reported_at text not null
);

insert into integrity_reports (subject, detail, reported_at)
select 'stock_balances', product_id, datetime('now')
from stock_balances
where quantity is not null and (typeof(quantity) != 'integer' or quantity < 0 or quantity >= 1000000000);

insert into integrity_reports (subject, detail, reported_at)
select 'stock_batches', id, datetime('now')
from stock_batches
where typeof(quantity) != 'integer' or quantity < 0 or quantity >= 1000000000;

create trigger if not exists stock_balances_guard
before insert on stock_balances
begin
  select case
    when new.quantity is not null and (typeof(new.quantity) != 'integer' or new.quantity < 0 or new.quantity >= 1000000000)
    then raise(abort, 'invalid_quantity')
  end;
end;

create trigger if not exists stock_balances_guard_update
before update of quantity on stock_balances
begin
  select case
    when new.quantity is not null and (typeof(new.quantity) != 'integer' or new.quantity < 0 or new.quantity >= 1000000000)
    then raise(abort, 'invalid_quantity')
  end;
end;

create trigger if not exists stock_batches_guard
before insert on stock_batches
begin
  select case
    when typeof(new.quantity) != 'integer' or new.quantity < 0 or new.quantity >= 1000000000
    then raise(abort, 'invalid_quantity')
  end;
end;

create trigger if not exists stock_batches_guard_update
before update of quantity on stock_batches
begin
  select case
    when typeof(new.quantity) != 'integer' or new.quantity < 0 or new.quantity >= 1000000000
    then raise(abort, 'invalid_quantity')
  end;
end;

create trigger if not exists products_money_guard
before update of selling_price_centavos on products
begin
  select case
    when new.selling_price_centavos is not null and (typeof(new.selling_price_centavos) != 'integer' or new.selling_price_centavos < 0 or new.selling_price_centavos >= 10000000000)
    then raise(abort, 'invalid_money')
  end;
end;
