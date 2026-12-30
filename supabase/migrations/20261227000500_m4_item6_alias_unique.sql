-- Keep one alias per product. Repeating the same alias is a successful retry.

delete from public.product_aliases aliases
where aliases.id in (
  select ranked.id
  from (
    select
      id,
      row_number() over (
        partition by product_id, lower(btrim(alias))
        order by id
      ) as position
    from public.product_aliases
  ) ranked
  where ranked.position > 1
);

create unique index if not exists product_aliases_product_alias_uidx
  on public.product_aliases (product_id, lower(btrim(alias)));

create or replace function public.admin_add_alias(p_product_id uuid, p_alias text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  current public.products;
  cleaned text := btrim(coalesce(p_alias, ''));
begin
  perform app_private.begin_operation();
  perform app_private.require_active_admin();
  if length(cleaned) = 0 then
    return jsonb_build_object('ok', false, 'error', 'Enter an alias.');
  end if;
  select * into current from public.products where id = p_product_id for update;
  if current.id is null then
    return jsonb_build_object('ok', false, 'error', 'missing_product');
  end if;
  if exists (
    select 1
    from public.product_aliases aliases
    where aliases.product_id = p_product_id
      and lower(btrim(aliases.alias)) = lower(cleaned)
  ) then
    return jsonb_build_object('ok', true, 'id', p_product_id);
  end if;
  insert into public.product_aliases (product_id, alias) values (p_product_id, cleaned);
  perform app_private.enqueue_product_snapshot(p_product_id, current.record_version);
  return jsonb_build_object('ok', true, 'id', p_product_id);
end;
$$;

revoke all on function public.admin_add_alias(uuid, text) from public, anon;
grant execute on function public.admin_add_alias(uuid, text) to authenticated;
