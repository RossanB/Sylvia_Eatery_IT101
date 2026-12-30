create table if not exists credential_secrets (
  identity_id text primary key references identities (id),
  password_salt blob not null,
  password_hash blob not null
);

insert into credential_secrets (identity_id, password_salt, password_hash)
select id, password_salt, password_hash from identities
where not exists (select 1 from credential_secrets where identity_id = identities.id);

alter table identities drop column password_salt;
alter table identities drop column password_hash;

create table if not exists stock_reconcile (
  product_id text primary key
);

insert into schema_compatibility (id, version) values (1, 4)
on conflict(id) do update set version = 4 where schema_compatibility.version < 4;

create trigger if not exists products_money_insert
before insert on products
begin
  select case
    when new.selling_price_centavos is not null and (typeof(new.selling_price_centavos) != 'integer' or new.selling_price_centavos < 0 or new.selling_price_centavos >= 10000000000)
    then raise(abort, 'invalid_money')
  end;
  select case
    when new.cost_centavos is not null and (typeof(new.cost_centavos) != 'integer' or new.cost_centavos < 0 or new.cost_centavos >= 10000000000)
    then raise(abort, 'invalid_money')
  end;
end;

create trigger if not exists products_cost_guard
before update of cost_centavos on products
begin
  select case
    when new.cost_centavos is not null and (typeof(new.cost_centavos) != 'integer' or new.cost_centavos < 0 or new.cost_centavos >= 10000000000)
    then raise(abort, 'invalid_money')
  end;
end;

create trigger if not exists product_costs_update_guard
before update of cost_centavos on product_costs
begin
  select case
    when new.cost_centavos is not null and (typeof(new.cost_centavos) != 'integer' or new.cost_centavos < 0 or new.cost_centavos >= 10000000000)
    then raise(abort, 'invalid_money')
  end;
end;

create trigger if not exists price_history_guard
before insert on price_history
begin
  select case
    when new.old_centavos is not null and (typeof(new.old_centavos) != 'integer' or new.old_centavos < 0 or new.old_centavos >= 10000000000)
      or new.new_centavos is not null and (typeof(new.new_centavos) != 'integer' or new.new_centavos < 0 or new.new_centavos >= 10000000000)
    then raise(abort, 'invalid_money')
  end;
end;

create trigger if not exists cost_history_guard
before insert on cost_history
begin
  select case
    when new.old_centavos is not null and (typeof(new.old_centavos) != 'integer' or new.old_centavos < 0 or new.old_centavos >= 10000000000)
      or new.new_centavos is not null and (typeof(new.new_centavos) != 'integer' or new.new_centavos < 0 or new.new_centavos >= 10000000000)
    then raise(abort, 'invalid_money')
  end;
end;

create trigger if not exists count_quantity_guard
before insert on count_submissions
begin
  select case
    when typeof(new.counted) != 'integer' or new.counted < 0 or new.counted >= 1000000000
    then raise(abort, 'invalid_quantity')
  end;
end;

create trigger if not exists stock_movements_update_guard
before update of quantity on stock_movements
begin
  select case
    when typeof(new.quantity) != 'integer' or new.quantity < 0 or new.quantity >= 1000000000
    then raise(abort, 'invalid_quantity')
  end;
end;

create trigger if not exists stock_batches_match_insert
after insert on stock_batches
when not exists (select 1 from stock_reconcile where product_id = new.product_id)
  and (select has_baseline from stock_balances where product_id = new.product_id) = 1
  and (select quantity from stock_balances where product_id = new.product_id)
      is not (select coalesce(sum(quantity), 0) from stock_batches where product_id = new.product_id)
begin
  select raise(abort, 'balance_mismatch');
end;

create trigger if not exists stock_batches_match_update
after update of quantity on stock_batches
when not exists (select 1 from stock_reconcile where product_id = new.product_id)
  and (select has_baseline from stock_balances where product_id = new.product_id) = 1
  and (select quantity from stock_balances where product_id = new.product_id)
      is not (select coalesce(sum(quantity), 0) from stock_batches where product_id = new.product_id)
begin
  select raise(abort, 'balance_mismatch');
end;

create trigger if not exists stock_balances_match
before update of quantity, has_baseline on stock_balances
when new.has_baseline = 1
  and not exists (select 1 from stock_reconcile where product_id = new.product_id)
  and new.quantity is not (select coalesce(sum(quantity), 0) from stock_batches where product_id = new.product_id)
begin
  select raise(abort, 'balance_mismatch');
end;
