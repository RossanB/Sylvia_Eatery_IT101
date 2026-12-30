alter table public.import_rows
  add column record_version bigint not null default 1 check (record_version >= 1);

create table public.source_mappings (
  id uuid primary key default gen_random_uuid(),
  source_name text not null,
  external_kind text not null,
  external_value text not null,
  product_id uuid not null references public.products (id) on delete restrict,
  unique (source_name, external_kind, external_value)
);

alter table public.source_mappings enable row level security;
alter table public.source_mappings force row level security;
revoke all on table public.source_mappings from public, anon, authenticated;
grant select on table public.source_mappings to authenticated;
create policy source_mappings_read on public.source_mappings
  for select to authenticated
  using (app_private.is_active_admin());

create function app_private.apply_import_decision(
  p_row_id uuid,
  p_job_id uuid,
  p_action text,
  p_product_id uuid,
  p_expected_version bigint
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  import_row public.import_rows;
  canonical text;
  resulting bigint;
  mapped_name text;
  mapped_kind text;
  mapped_value text;
  updated integer;
begin
  if p_expected_version is null or p_expected_version < 1 then
    raise exception 'unversioned_import_review' using errcode = 'P0001';
  end if;
  canonical := case p_action
    when 'approve' then 'approved'
    when 'approved' then 'approved'
    when 'link' then 'linked'
    when 'linked' then 'linked'
    when 'reject' then 'rejected'
    when 'rejected' then 'rejected'
    else null
  end;
  if canonical is null then
    raise exception 'invalid_review' using errcode = 'P0001';
  end if;
  select * into import_row from public.import_rows where id = p_row_id for update;
  if import_row.id is null then
    raise exception 'missing_row' using errcode = 'P0001';
  end if;
  if p_job_id is not null and p_job_id is distinct from import_row.job_id then
    raise exception 'version_conflict' using errcode = 'P0001';
  end if;
  resulting := p_expected_version + 1;
  if canonical = 'linked' and p_product_id is null then
    raise exception 'missing_product' using errcode = 'P0001';
  end if;
  if canonical in ('linked', 'approved') and p_product_id is not null
     and not exists (select 1 from public.products where id = p_product_id) then
    raise exception 'missing_product' using errcode = 'P0001';
  end if;
  mapped_name := import_row.raw->>'source_name';
  mapped_kind := split_part(coalesce(import_row.raw->>'source_key', ''), ':', 1);
  mapped_value := substr(coalesce(import_row.raw->>'source_key', ''), length(mapped_kind) + 2);
  if import_row.record_version = resulting and import_row.review_status = canonical then
    if canonical = 'linked' then
      if mapped_name is null or mapped_kind = '' or mapped_value = '' then
        raise exception 'mapping_unavailable' using errcode = 'P0001';
      end if;
      if not exists (
        select 1 from public.source_mappings mappings
        where mappings.source_name = mapped_name
          and mappings.external_kind = mapped_kind
          and mappings.external_value = mapped_value
          and mappings.product_id = p_product_id
      ) then
        raise exception 'version_conflict' using errcode = 'P0001';
      end if;
    end if;
    return 'duplicate';
  end if;
  if import_row.review_status <> 'pending' or import_row.record_version is distinct from p_expected_version then
    raise exception 'version_conflict' using errcode = 'P0001';
  end if;
  if canonical = 'linked' then
    if mapped_name is null or mapped_kind = '' or mapped_value = '' then
      raise exception 'mapping_unavailable' using errcode = 'P0001';
    end if;
    insert into public.source_mappings (source_name, external_kind, external_value, product_id)
    values (mapped_name, mapped_kind, mapped_value, p_product_id)
    on conflict (source_name, external_kind, external_value) do update
      set product_id = excluded.product_id
      where public.source_mappings.product_id = excluded.product_id;
    if not exists (
      select 1 from public.source_mappings mappings
      where mappings.source_name = mapped_name
        and mappings.external_kind = mapped_kind
        and mappings.external_value = mapped_value
        and mappings.product_id = p_product_id
    ) then
      raise exception 'version_conflict' using errcode = 'P0001';
    end if;
  end if;
  update public.import_rows
  set review_status = canonical,
      record_version = public.import_rows.record_version + 1
  where id = import_row.id
    and review_status = 'pending'
    and record_version = p_expected_version;
  get diagnostics updated = row_count;
  if updated <> 1 then
    raise exception 'version_conflict' using errcode = 'P0001';
  end if;
  return 'applied';
end;
$$;

revoke all on function app_private.apply_import_decision(uuid, uuid, text, uuid, bigint) from public, anon, authenticated;

drop function public.admin_review_import_row(uuid, text, uuid);

create function public.admin_review_import_row(
  p_row_id uuid,
  p_action text,
  p_product_id uuid,
  p_expected_version bigint
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  import_row public.import_rows;
  outcome text;
  canonical text;
  mapped_name text;
  mapped_kind text;
  mapped_value text;
begin
  perform app_private.begin_operation();
  perform app_private.require_active_admin();
  if p_expected_version is null then
    raise exception 'unversioned_import_review' using errcode = 'P0001';
  end if;
  select * into import_row from public.import_rows where id = p_row_id;
  if import_row.id is null then
    raise exception 'missing_row' using errcode = 'P0001';
  end if;
  outcome := app_private.apply_import_decision(p_row_id, import_row.job_id, p_action, p_product_id, p_expected_version);
  if outcome = 'applied' then
    canonical := case p_action
      when 'approve' then 'approved'
      when 'approved' then 'approved'
      when 'link' then 'linked'
      when 'linked' then 'linked'
      else 'rejected'
    end;
    mapped_name := import_row.raw->>'source_name';
    mapped_kind := split_part(coalesce(import_row.raw->>'source_key', ''), ':', 1);
    mapped_value := substr(coalesce(import_row.raw->>'source_key', ''), length(mapped_kind) + 2);
    perform app_private.enqueue_command(
      'import_row_reviewed',
      jsonb_build_object(
        'representation', 'versioned_patch',
        'payload_version', 1,
        'operation_id', app_private.current_operation(),
        'row_id', p_row_id,
        'job_id', import_row.job_id,
        'action', canonical,
        'product_id', p_product_id,
        'expected_version', p_expected_version,
        'record_version', p_expected_version + 1,
        'source_name', mapped_name,
        'source_kind', mapped_kind,
        'source_value', mapped_value,
        'import_type', import_row.raw->>'import_type'
      ),
      p_expected_version,
      1
    );
  end if;
  return jsonb_build_object('ok', true, 'duplicate', outcome = 'duplicate');
end;
$$;

revoke all on function public.admin_review_import_row(uuid, text, uuid, bigint) from public, anon;
grant execute on function public.admin_review_import_row(uuid, text, uuid, bigint) to authenticated;

create function app_private.apply_import_review(p_event jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  payload jsonb := p_event->'payload';
  expected bigint := nullif(p_event->>'base_version', '')::bigint;
  resulting bigint := nullif(payload->>'record_version', '')::bigint;
begin
  if expected is null then
    raise exception 'unversioned_import_review' using errcode = 'P0001';
  end if;
  if resulting is not null and resulting is distinct from expected + 1 then
    raise exception 'version_conflict' using errcode = 'P0001';
  end if;
  perform app_private.apply_import_decision(
    (payload->>'row_id')::uuid,
    nullif(payload->>'job_id', '')::uuid,
    payload->>'action',
    nullif(payload->>'product_id', '')::uuid,
    expected
  );
end;
$$;

revoke all on function app_private.apply_import_review(jsonb) from public, anon, authenticated;

do $$
declare
  source text;
  restock_old text := $old$if event_type = 'restock_checkoff' then
      perform app_private.apply_kiosk_restock(payload, nullif(p_event->>'base_version', '')::bigint);$old$;
  restock_new text := $new$if event_type = 'import_row_reviewed' then
      perform app_private.apply_import_review(p_event);
    elsif event_type = 'restock_checkoff' then
      perform app_private.apply_kiosk_restock(payload, nullif(p_event->>'base_version', '')::bigint);$new$;
begin
  select pg_get_functiondef('app_private.apply_event(jsonb,uuid)'::regprocedure) into source;
  if position(restock_old in source) = 0 then
    raise exception 'phase5a apply_event source did not match';
  end if;
  execute replace(source, restock_old, restock_new);
end;
$$;
