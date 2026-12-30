alter table public.import_rows
  add column decision_product_id uuid references public.products (id) on delete restrict;

update public.import_rows
set decision_product_id = products.id
from public.products
where import_rows.review_status = 'approved'
  and import_rows.decision_product_id is null
  and products.id::text = import_rows.raw->>'draft_id';

update public.import_rows
set decision_product_id = mappings.product_id
from public.source_mappings mappings
where import_rows.review_status = 'linked'
  and import_rows.decision_product_id is null
  and mappings.source_name = import_rows.raw->>'source_name'
  and mappings.external_kind = split_part(coalesce(import_rows.raw->>'source_key', ''), ':', 1)
  and mappings.external_value = substr(
    coalesce(import_rows.raw->>'source_key', ''),
    length(split_part(coalesce(import_rows.raw->>'source_key', ''), ':', 1)) + 2
  );

create or replace function app_private.apply_import_decision(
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
  stored_target uuid;
  proposed_target uuid;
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
  if p_job_id is null or p_job_id is distinct from import_row.job_id then
    raise exception 'version_conflict' using errcode = 'P0001';
  end if;
  resulting := p_expected_version + 1;
  mapped_name := import_row.raw->>'source_name';
  mapped_kind := split_part(coalesce(import_row.raw->>'source_key', ''), ':', 1);
  mapped_value := substr(coalesce(import_row.raw->>'source_key', ''), length(mapped_kind) + 2);
  stored_target := import_row.decision_product_id;
  if stored_target is null and canonical = 'approved' then
    stored_target := nullif(import_row.raw->>'draft_id', '')::uuid;
  end if;
  if stored_target is null and canonical = 'linked' then
    select mappings.product_id into stored_target
    from public.source_mappings mappings
    where mappings.source_name = mapped_name
      and mappings.external_kind = mapped_kind
      and mappings.external_value = mapped_value;
  end if;
  proposed_target := p_product_id;
  if canonical = 'approved' then
    if proposed_target is null then
      proposed_target := stored_target;
    end if;
    if proposed_target is null or stored_target is null or proposed_target is distinct from stored_target then
      raise exception 'version_conflict' using errcode = 'P0001';
    end if;
    if not exists (select 1 from public.products where id = proposed_target) then
      raise exception 'missing_product' using errcode = 'P0001';
    end if;
  elsif canonical = 'linked' then
    if proposed_target is null then
      raise exception 'missing_product' using errcode = 'P0001';
    end if;
    if not exists (select 1 from public.products where id = proposed_target) then
      raise exception 'missing_product' using errcode = 'P0001';
    end if;
  elsif proposed_target is not null and stored_target is not null and proposed_target is distinct from stored_target then
    raise exception 'version_conflict' using errcode = 'P0001';
  elsif proposed_target is not null and stored_target is null and nullif(import_row.raw->>'draft_id', '') is not null
        and proposed_target is distinct from nullif(import_row.raw->>'draft_id', '')::uuid then
    raise exception 'version_conflict' using errcode = 'P0001';
  elsif proposed_target is not null and stored_target is null and nullif(import_row.raw->>'draft_id', '') is null then
    raise exception 'version_conflict' using errcode = 'P0001';
  end if;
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
          and mappings.product_id = proposed_target
      ) then
        raise exception 'version_conflict' using errcode = 'P0001';
      end if;
    end if;
    if canonical = 'approved' and import_row.decision_product_id is distinct from proposed_target then
      raise exception 'version_conflict' using errcode = 'P0001';
    end if;
    if canonical = 'linked' and import_row.decision_product_id is not null
       and import_row.decision_product_id is distinct from proposed_target then
      raise exception 'version_conflict' using errcode = 'P0001';
    end if;
    if canonical = 'rejected' and proposed_target is not null
       and import_row.decision_product_id is not null
       and import_row.decision_product_id is distinct from proposed_target then
      raise exception 'version_conflict' using errcode = 'P0001';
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
    values (mapped_name, mapped_kind, mapped_value, proposed_target)
    on conflict (source_name, external_kind, external_value) do update
      set product_id = excluded.product_id
      where public.source_mappings.product_id = excluded.product_id;
    if not exists (
      select 1 from public.source_mappings mappings
      where mappings.source_name = mapped_name
        and mappings.external_kind = mapped_kind
        and mappings.external_value = mapped_value
        and mappings.product_id = proposed_target
    ) then
      raise exception 'version_conflict' using errcode = 'P0001';
    end if;
  end if;
  update public.import_rows
  set review_status = canonical,
      record_version = public.import_rows.record_version + 1,
      decision_product_id = case
        when canonical in ('approved', 'linked') then proposed_target
        else public.import_rows.decision_product_id
      end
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

create function public.sync_import_review_state(p_row_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  device public.kiosk_devices;
  import_row public.import_rows;
  mapped_name text;
  mapped_kind text;
  mapped_value text;
  mapped_product uuid;
begin
  device := app_private.require_device();
  select * into import_row from public.import_rows where id = p_row_id;
  if import_row.id is null then
    raise exception 'missing_row' using errcode = 'P0001';
  end if;
  mapped_name := import_row.raw->>'source_name';
  mapped_kind := split_part(coalesce(import_row.raw->>'source_key', ''), ':', 1);
  mapped_value := substr(coalesce(import_row.raw->>'source_key', ''), length(mapped_kind) + 2);
  select mappings.product_id into mapped_product
  from public.source_mappings mappings
  where mappings.source_name = mapped_name
    and mappings.external_kind = mapped_kind
    and mappings.external_value = mapped_value;
  return jsonb_build_object(
    'device_id', device.id,
    'generation', device.generation,
    'row_id', import_row.id,
    'job_id', import_row.job_id,
    'review_status', import_row.review_status,
    'record_version', import_row.record_version,
    'draft_id', nullif(import_row.raw->>'draft_id', ''),
    'decision_product_id', import_row.decision_product_id,
    'mapping_product_id', mapped_product,
    'source_name', mapped_name,
    'source_kind', mapped_kind,
    'source_value', mapped_value
  );
end;
$$;

revoke all on function public.sync_import_review_state(uuid) from public, anon;
grant execute on function public.sync_import_review_state(uuid) to authenticated;

create or replace function public.admin_review_import_row(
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
  decided uuid;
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
    select import_rows.decision_product_id into decided
    from public.import_rows
    where import_rows.id = p_row_id;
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
        'product_id', coalesce(decided, p_product_id),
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
