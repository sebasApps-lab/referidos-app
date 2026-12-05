-- Review candidate, outside the migration tree. Run in the migrator's transaction.

set local lock_timeout = '3s';
set local statement_timeout = '10s';

do $preflight$
declare
  expected record;
begin
  for expected in
    select * from (values
      ('public.ops_telemetry_ingest_batch(text,text,text,text,text,jsonb)', '339015f350acce9654cb6834226e5b27a1ff45447b670e7aa3c5cf08a9acdf60'),
      ('public.ops_telemetry_rollover_hot_to_cold(integer)', '4f5b10fb40abd5a2ca7dd1fa7e04669456b6a771fcb54117b8083e2d8c288a47'),
      ('public.ops_telemetry_purge_expired()', 'cfab713f68cf6c7e8f31674683c9989428a968dc080e3d0ab3fa33e48239622e'),
      ('public.ops_telemetry_ingest_dlq_purge_groups_upsert_row(text,text,text,text,timestamptz,timestamptz)', '388c0a1e027503908df23edaaf2bec5889b44c988afee4dba172e452d9fc91d7'),
      ('public.ops_telemetry_ingest_dlq_purge_groups_upsert_row(text,text,text,text,timestamptz,timestamptz,integer,integer)', '5be6f9874b58f57a140710e4220e4d62d30b497be592e92a3e85c1ffd492684d'),
      ('public.ops_telemetry_ingest_dlq_purge_groups_remove_row(text,text,text,text,timestamptz)', '9c0f835b9a6ea175c0fc2889f9fc0eae8fdecfe9433fcdd0fa65285c7bb5018e'),
      ('public.ops_telemetry_ingest_dlq_purge_groups_remove_row(text,text,text,text,timestamptz,integer,integer)', 'b951fcd52c33d1e93cd7f17aa668e0fad60c1652956b43f9d8e2677fc70b375a')
    ) as known(signature, sha256)
  loop
    if encode(sha256(convert_to(pg_get_functiondef(to_regprocedure(expected.signature)), 'UTF8')), 'hex')
        is distinct from expected.sha256 then
      raise exception 'OPS telemetry baseline changed: %', expected.signature;
    end if;
  end loop;
  if (select count(*) from pg_catalog.pg_proc p
      where p.pronamespace = 'public'::regnamespace
        and p.proname in ('ops_telemetry_ingest_dlq_purge_groups_upsert_row',
                          'ops_telemetry_ingest_dlq_purge_groups_remove_row')) <> 4 then
    raise exception 'Unexpected OPS telemetry projection mutator overloads';
  end if;
end;
$preflight$;

-- The nullable hash is written for newly accepted events only. Legacy keys
-- remain unchanged and can be corroborated against their retained materialization.
alter table public.ops_telemetry_ingested_keys
  add column event_sha256 text,
  add constraint ops_telemetry_ingested_keys_event_sha256_check
    check (event_sha256 ~ '^[0-9a-f]{64}$') not valid;

create or replace function public.ops_telemetry_ingest_batch(
  p_source_project_ref text,
  p_source_env_key text,
  p_actor text default null::text,
  p_panel_key text default null::text,
  p_mode text default 'hot'::text,
  p_batch jsonb default '[]'::jsonb
)
returns table(source_event_key text, status text, detail text, event_id uuid)
language plpgsql
security definer
set search_path to 'pg_catalog', 'public'
as $function$
declare
  v_item jsonb;
  v_project text := coalesce(nullif(trim(p_source_project_ref), ''), 'unknown_project');
  v_environment text := coalesce(nullif(trim(p_source_env_key), ''), 'unknown_env');
  v_mode text := coalesce(nullif(trim(p_mode), ''), 'hot');
begin
  if jsonb_typeof(p_batch) is distinct from 'array' then
    raise exception 'ops_telemetry_ingest_batch: p_batch must be a JSON array' using errcode = '22023';
  end if;

  -- Each request takes ledger locks in the same key order. Receipts are keyed.
  for v_item in
    select input.item from jsonb_array_elements(p_batch) with ordinality as input(item, position)
    order by nullif(trim(input.item->>'source_event_key'), '') collate "C", input.position
  loop
    declare
      v_key text := nullif(trim(v_item->>'source_event_key'), '');
      v_domain text := nullif(trim(v_item->>'domain'), '');
      v_table text := coalesce(nullif(trim(v_item->>'source_table'), ''), 'unknown_table');
      v_row text := coalesce(nullif(trim(v_item->>'source_row_id'), ''), 'unknown_row');
      v_app text := coalesce(nullif(trim(v_item->>'source_app_id'), ''), 'unknown_app');
      v_type text := coalesce(nullif(trim(v_item->>'event_type'), ''), 'event');
      v_tier text := case when lower(v_item->>'retention_tier') = 'long' then 'long' else 'short' end;
      v_payload jsonb := case when jsonb_typeof(v_item->'payload') in ('object', 'array')
        then v_item->'payload' else '{}'::jsonb end;
      v_tenant uuid;
      v_input_time timestamptz;
      v_occurred_at timestamptz := now();
      v_key_row public.ops_telemetry_ingested_keys%rowtype;
      v_hash text;
      v_retained_count integer;
      v_retained_match boolean;
      v_reason text := 'event_rejected';
      v_payload_type text := coalesce(jsonb_typeof(v_item->'payload'), 'missing');
      v_payload_keys text[] := '{}';
      v_payload_key_count integer := 0;
    begin
      source_event_key := coalesce(v_key, '');
      event_id := null;
      detail := null;

      if jsonb_typeof(v_item) is distinct from 'object' or v_key is null then
        v_reason := 'invalid_event_key';
        raise exception 'invalid event key' using errcode = '22023';
      end if;
      if v_domain is null or v_domain not in ('observability', 'support', 'prelaunch_analytics', 'prelaunch_waitlist', 'versioning') then
        v_reason := 'invalid_domain';
        raise exception 'invalid domain' using errcode = '22023';
      end if;
      v_reason := 'invalid_tenant_id';
      v_tenant := (v_item->>'tenant_id')::uuid;
      if v_tenant is null then
        raise exception 'missing tenant' using errcode = '22023';
      end if;
      v_reason := 'event_rejected';

      begin
        v_input_time := (v_item->>'occurred_at')::timestamptz;
      exception
        when data_exception then
          v_input_time := null;
      end;
      v_occurred_at := coalesce(v_input_time, v_occurred_at);
      v_hash := encode(sha256(convert_to(jsonb_build_array(
        v_project, v_environment, v_tenant, v_domain, v_tier, v_table, v_row, v_app, v_type,
        extract(epoch from v_input_time), v_payload
      )::text, 'UTF8')), 'hex');

      insert into public.ops_telemetry_ingested_keys as ledger (
        source_event_key, tenant_id, source_project_ref, source_env_key, domain, retention_tier,
        first_seen_at, last_seen_at, event_sha256
      )
      values (v_key, v_tenant, v_project, v_environment, v_domain, v_tier, now(), now(), v_hash)
      on conflict on constraint ops_telemetry_ingested_keys_pkey do nothing;

      if found then
        insert into public.ops_telemetry_events_hot as hot (
          tenant_id, domain, source_project_ref, source_env_key,
          source_app_id, source_table, source_row_id, source_event_key,
          event_type, retention_tier, payload, occurred_at,
          ingest_mode, ingest_actor, panel_key, ingested_at
        )
        values (
          v_tenant, v_domain, v_project, v_environment,
          v_app, v_table, v_row, v_key,
          v_type, v_tier, v_payload, v_occurred_at,
          v_mode, nullif(trim(p_actor), ''), nullif(trim(p_panel_key), ''), now()
        )
        returning hot.id into event_id;
        status := 'accepted';
        return next;
        continue;
      end if;

      select k.* into v_key_row
      from public.ops_telemetry_ingested_keys k
      where k.source_event_key = v_key
      for update;

      if not found then
        status := 'unresolved';
        detail := 'ledger_changed';
        return next;
        continue;
      end if;

      if (v_key_row.source_project_ref, v_key_row.source_env_key, v_key_row.tenant_id, v_key_row.domain, v_key_row.retention_tier)
          is distinct from (v_project, v_environment, v_tenant, v_domain, v_tier)
          or (v_key_row.event_sha256 is not null and v_key_row.event_sha256 <> v_hash) then
        v_reason := 'source_event_key_collision';
        raise exception 'source event identity conflict' using errcode = '22023';
      end if;

      if v_key_row.event_sha256 is null then
        select count(*), bool_and(
          (kept.source_project_ref, kept.source_env_key, kept.tenant_id, kept.domain, kept.retention_tier,
           kept.source_table, kept.source_row_id, kept.source_app_id, kept.event_type, kept.occurred_at, kept.payload)
          is not distinct from
          (v_project, v_environment, v_tenant, v_domain, v_tier,
           v_table, v_row, v_app, v_type, v_input_time, v_payload)
        ) into v_retained_count, v_retained_match
        from (
          select h.source_project_ref, h.source_env_key, h.tenant_id, h.domain, h.retention_tier,
                 h.source_table, h.source_row_id, h.source_app_id, h.event_type, h.occurred_at, h.payload
          from public.ops_telemetry_events_hot h where h.source_event_key = v_key
          union all
          select c.source_project_ref, c.source_env_key, c.tenant_id, c.domain, c.retention_tier,
                 c.source_table, c.source_row_id, c.source_app_id, c.event_type, c.occurred_at, c.payload
          from public.ops_telemetry_events_cold c where c.source_event_key = v_key
        ) as kept;

        if v_retained_count <> 1 or v_input_time is null then
          status := 'unresolved';
          detail := 'legacy_identity_unverified';
          return next;
          continue;
        end if;
        if v_retained_match is distinct from true then
          v_reason := 'source_event_key_collision';
          raise exception 'source event identity conflict' using errcode = '22023';
        end if;
      end if;

      update public.ops_telemetry_ingested_keys k
      set last_seen_at = greatest(k.last_seen_at, now()),
          updated_at = greatest(k.updated_at, now())
      where k.source_event_key = v_key;
      status := 'duplicate';
      detail := 'already_ingested';
      return next;
    exception
      -- Integrity and input errors roll back this item's ledger/event writes.
      -- Operational failures propagate. The requester cannot infer delivery.
      when data_exception or integrity_constraint_violation then
        if v_payload_type = 'object' then
          select coalesce(array_agg(keys.key order by keys.key), '{}'::text[])
          into v_payload_keys
          from (select f.key from jsonb_object_keys(v_item->'payload') as f(key) order by f.key limit 12) keys;
          select count(*) into v_payload_key_count from jsonb_object_keys(v_item->'payload');
        elsif v_payload_type = 'array' then
          v_payload_key_count := jsonb_array_length(v_item->'payload');
        end if;

        insert into public.ops_telemetry_ingest_dlq (
          tenant_id, source_project_ref, source_env_key, source_event_key, domain, reason,
          source_table, source_row_id, source_app_id, event_type, retention_tier, occurred_at,
          ingest_mode, panel_key, payload_type, payload_keys, payload_key_count, payload_size_bytes,
          raw_event_size_bytes, expires_at
        )
        values (
          v_tenant, v_project, v_environment, v_key, v_domain, v_reason,
          v_table, v_row, v_app, v_type, v_tier, v_occurred_at,
          v_mode, nullif(trim(p_panel_key), ''), v_payload_type, v_payload_keys, v_payload_key_count,
          coalesce(octet_length((v_item->'payload')::text), 0), octet_length(v_item::text), now() + interval '3 days'
        );
        source_event_key := coalesce(v_key, '');
        status := 'rejected';
        detail := v_reason;
        event_id := null;
        return next;
    end;
  end loop;
end;
$function$;

do $verify_acl$
declare
  v_signature text;
  v_function oid;
begin
  foreach v_signature in array array[
    'public.ops_telemetry_ingest_batch(text,text,text,text,text,jsonb)',
    'public.ops_telemetry_rollover_hot_to_cold(integer)',
    'public.ops_telemetry_purge_expired()',
    'public.ops_telemetry_ingest_dlq_purge_groups_upsert_row(text,text,text,text,timestamptz,timestamptz)',
    'public.ops_telemetry_ingest_dlq_purge_groups_upsert_row(text,text,text,text,timestamptz,timestamptz,integer,integer)',
    'public.ops_telemetry_ingest_dlq_purge_groups_remove_row(text,text,text,text,timestamptz)',
    'public.ops_telemetry_ingest_dlq_purge_groups_remove_row(text,text,text,text,timestamptz,integer,integer)'
  ]
  loop
    execute 'revoke execute on function ' || v_signature || ' from public, anon, authenticated';
    execute 'grant execute on function ' || v_signature || ' to service_role';
    v_function := v_signature::regprocedure;
    if has_function_privilege('anon', v_function, 'EXECUTE')
        or has_function_privilege('authenticated', v_function, 'EXECUTE')
        or not has_function_privilege('service_role', v_function, 'EXECUTE')
        or not has_function_privilege('postgres', v_function, 'EXECUTE') then
      raise exception 'Unexpected telemetry RPC ACL: %', v_signature;
    end if;
  end loop;
end;
$verify_acl$;
