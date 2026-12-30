create or replace function app_private.canonical_import_status(p_status text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case p_status
    when 'approve' then 'approved'
    when 'approved' then 'approved'
    when 'link' then 'linked'
    when 'linked' then 'linked'
    when 'reject' then 'rejected'
    when 'rejected' then 'rejected'
    when 'pending' then 'pending'
    else null
  end;
$$;

create or replace function app_private.canonicalize_historical_import_statuses()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.import_rows
  set review_status = 'approved'
  where review_status = 'approve'
    and (
      decision_product_id is not null
      or (
        nullif(raw->>'draft_id', '') is not null
        and exists (select 1 from public.products where id = (raw->>'draft_id')::uuid)
      )
    );

  update public.import_rows
  set review_status = 'linked'
  where review_status = 'link'
    and (
      decision_product_id is not null
      or exists (
        select 1
        from public.source_mappings mappings
        where mappings.source_name = import_rows.raw->>'source_name'
          and mappings.external_kind = split_part(coalesce(import_rows.raw->>'source_key', ''), ':', 1)
          and mappings.external_value = substr(
            coalesce(import_rows.raw->>'source_key', ''),
            length(split_part(coalesce(import_rows.raw->>'source_key', ''), ':', 1)) + 2
          )
      )
    );

  update public.import_rows
  set review_status = 'rejected'
  where review_status = 'reject';
end;
$$;

select app_private.canonicalize_historical_import_statuses();

create or replace function app_private.allowlisted_import_raw(p_raw jsonb)
returns jsonb
language plpgsql
immutable
set search_path = ''
as $$
declare
  allowed text[] := array[
    'import_type', 'source_name', 'row_number', 'match_status', 'draft_id',
    'source_key', 'original_name', 'barcode', 'code', 'suggested_category'
  ];
  key text;
  value jsonb;
begin
  if p_raw is null or jsonb_typeof(p_raw) is distinct from 'object' then
    raise exception 'invalid_payload' using errcode = 'P0001';
  end if;
  for key, value in select * from jsonb_each(p_raw) loop
    if not (key = any (allowed)) then
      raise exception 'invalid_payload' using errcode = 'P0001';
    end if;
    if key = 'row_number' then
      if jsonb_typeof(value) is distinct from 'number' or (value::text)::numeric <> trunc((value::text)::numeric) then
        raise exception 'invalid_payload' using errcode = 'P0001';
      end if;
    elsif key = 'draft_id' then
      if jsonb_typeof(value) not in ('null', 'string') then
        raise exception 'invalid_payload' using errcode = 'P0001';
      end if;
      if jsonb_typeof(value) = 'string' and (value #>> '{}') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' then
        raise exception 'invalid_payload' using errcode = 'P0001';
      end if;
    else
      if jsonb_typeof(value) not in ('null', 'string') then
        raise exception 'invalid_payload' using errcode = 'P0001';
      end if;
      if jsonb_typeof(value) = 'string' and char_length(value #>> '{}') > 500 then
        raise exception 'invalid_payload' using errcode = 'P0001';
      end if;
    end if;
  end loop;
  return p_raw;
end;
$$;

create or replace function app_private.guard_import_raw()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.raw := app_private.allowlisted_import_raw(new.raw);
  return new;
end;
$$;

drop trigger if exists import_rows_raw_allowlist on public.import_rows;
create trigger import_rows_raw_allowlist
before insert or update of raw on public.import_rows
for each row execute function app_private.guard_import_raw();

create or replace function app_private.apply_import_job(p_payload jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  incoming_job uuid := (p_payload->>'job_id')::uuid;
  existing public.import_jobs;
begin
  select * into existing from public.import_jobs where id = incoming_job;
  if existing.id is null then
    insert into public.import_jobs (id, source_name, file_hash, status)
    values (incoming_job, p_payload->>'source_name', p_payload->>'file_hash', 'staged');
    return;
  end if;
  if existing.file_hash is distinct from p_payload->>'file_hash' then
    raise exception 'version_conflict' using errcode = 'P0001';
  end if;
  if existing.status = 'cancelled' and coalesce((p_payload->>'restage')::boolean, false) then
    delete from public.import_rows where public.import_rows.job_id = incoming_job and review_status = 'pending';
    if exists (select 1 from public.import_rows where public.import_rows.job_id = incoming_job) then
      raise exception 'version_conflict' using errcode = 'P0001';
    end if;
    update public.import_jobs set status = 'staged', source_name = coalesce(p_payload->>'source_name', source_name) where id = incoming_job;
    return;
  end if;
  if existing.status = 'cancelled' then
    raise exception 'version_conflict' using errcode = 'P0001';
  end if;
end;
$$;

create or replace function app_private.apply_import_row(p_payload jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  job public.import_jobs;
  raw jsonb;
begin
  select * into job from public.import_jobs where id = (p_payload->>'job_id')::uuid;
  if job.id is null then
    raise exception 'missing_row' using errcode = 'P0001';
  end if;
  if job.status = 'cancelled' then
    raise exception 'version_conflict' using errcode = 'P0001';
  end if;
  raw := app_private.allowlisted_import_raw(coalesce(p_payload->'raw', '{}'::jsonb));
  insert into public.import_rows (id, job_id, row_number, raw)
  values (
    (p_payload->>'row_id')::uuid,
    job.id,
    (p_payload->>'row_number')::integer,
    raw
  )
  on conflict (id) do nothing;
end;
$$;

create or replace function app_private.apply_import_cancel(p_payload jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  incoming_job uuid := (p_payload->>'job_id')::uuid;
begin
  update public.import_jobs set status = 'cancelled' where id = incoming_job;
  if not found then
    insert into public.import_jobs (id, source_name, file_hash, status)
    values (incoming_job, p_payload->>'source_name', p_payload->>'file_hash', 'cancelled');
  end if;
end;
$$;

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
  job public.import_jobs;
  canonical text;
  resulting bigint;
  mapped_name text;
  mapped_kind text;
  mapped_value text;
  stored_target uuid;
  proposed_target uuid;
  updated integer;
  stored_status text;
begin
  if p_expected_version is null or p_expected_version < 1 then
    raise exception 'unversioned_import_review' using errcode = 'P0001';
  end if;
  canonical := app_private.canonical_import_status(p_action);
  if canonical is null or canonical = 'pending' then
    raise exception 'invalid_review' using errcode = 'P0001';
  end if;
  select * into import_row from public.import_rows where id = p_row_id for update;
  if import_row.id is null then
    raise exception 'missing_row' using errcode = 'P0001';
  end if;
  if p_job_id is null or p_job_id is distinct from import_row.job_id then
    raise exception 'version_conflict' using errcode = 'P0001';
  end if;
  select * into job from public.import_jobs where id = import_row.job_id;
  if job.status = 'cancelled' then
    raise exception 'version_conflict' using errcode = 'P0001';
  end if;
  stored_status := app_private.canonical_import_status(import_row.review_status);
  resulting := p_expected_version + 1;
  mapped_name := import_row.raw->>'source_name';
  mapped_kind := split_part(coalesce(import_row.raw->>'source_key', ''), ':', 1);
  mapped_value := substr(coalesce(import_row.raw->>'source_key', ''), length(mapped_kind) + 2);
  if mapped_kind = 'txn' then
    raise exception 'mapping_unavailable' using errcode = 'P0001';
  end if;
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
  if import_row.record_version = resulting and stored_status = canonical then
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

create or replace function public.sync_import_review_state(p_row_id uuid)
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

do $$
declare
  source text;
  job_old text := $old$elsif event_type = 'import_job_staged' then
    insert into public.import_jobs (id, source_name, file_hash)
    values ((payload->>'job_id')::uuid, payload->>'source_name', payload->>'file_hash');
  elsif event_type = 'import_row_staged' then
    insert into public.import_rows (id, job_id, row_number, raw)
    values (
      (payload->>'row_id')::uuid,
      (payload->>'job_id')::uuid,
      (payload->>'row_number')::integer,
      coalesce(payload->'raw', '{}'::jsonb)
    );$old$;
  job_new text := $new$elsif event_type = 'import_job_staged' then
    perform app_private.apply_import_job(payload);
  elsif event_type = 'import_row_staged' then
    perform app_private.apply_import_row(payload);
  elsif event_type = 'import_job_cancelled' then
    perform app_private.apply_import_cancel(payload);$new$;
begin
  select pg_get_functiondef('app_private.apply_event(jsonb,uuid)'::regprocedure) into source;
  if position(job_old in source) = 0 then
    raise exception 'phase5b apply_event source did not match';
  end if;
  execute replace(source, job_old, job_new);
end;
$$;

revoke all on function app_private.canonical_import_status(text) from public, anon, authenticated;
revoke all on function app_private.canonicalize_historical_import_statuses() from public, anon, authenticated;
revoke all on function app_private.allowlisted_import_raw(jsonb) from public, anon, authenticated;
revoke all on function app_private.guard_import_raw() from public, anon, authenticated;
revoke all on function app_private.apply_import_job(jsonb) from public, anon, authenticated;
revoke all on function app_private.apply_import_row(jsonb) from public, anon, authenticated;
revoke all on function app_private.apply_import_cancel(jsonb) from public, anon, authenticated;
revoke all on function app_private.apply_import_decision(uuid, uuid, text, uuid, bigint) from public, anon, authenticated;
