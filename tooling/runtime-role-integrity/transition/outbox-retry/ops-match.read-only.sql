-- Future authorized inspection, only on Referidos OPS ymhaveuksdzlfuecvkmx.
-- Bind one validated JSON array (maximum 200 private DEV snapshot rows) as $1.
-- Each item contains ordinal, source_event_key, tenant_id, payload_sha256, logical_group_sha256.
-- The result contains only ordinals and evidence states. Absence does not prove non-delivery.
with context as (
  select pg_catalog.current_setting('transaction_read_only') = 'on'
     and not pg_catalog.row_security_active('public.ops_telemetry_ingested_keys'::regclass)
     and not pg_catalog.row_security_active('public.ops_telemetry_events_hot'::regclass)
     and not pg_catalog.row_security_active('public.ops_telemetry_events_cold'::regclass)
     and not pg_catalog.row_security_active('public.ops_telemetry_ingest_dlq'::regclass)
     as full_read
), input as (
  select * from jsonb_to_recordset($1::jsonb) as i(
    ordinal integer, source_event_key text, tenant_id uuid,
    payload_sha256 text, logical_group_sha256 text
  )
), valid as (
  select count(*) between 1 and 200
     and count(distinct ordinal) = count(*) and count(distinct source_event_key) = count(*)
     and bool_and(ordinal > 0 and tenant_id is not null and nullif(source_event_key, '') is not null
          and coalesce(payload_sha256 ~ '^[0-9a-f]{64}$', false)
          and coalesce(logical_group_sha256 ~ '^[0-9a-f]{64}$', false))
     as well_formed
  from input
), evidence as (
  select i.ordinal,
         k.source_event_key is not null as key_found,
         coalesce(k.tenant_id = i.tenant_id and k.source_project_ref = 'btvrtxdizqsqrzdsgvsj'
           and k.source_env_key = 'dev', false) as key_matches,
         coalesce(k.expires_at > now(), false) as key_unexpired,
         e.total as event_count, e.exact as matching_event_count,
         exists (
           select 1 from public.ops_telemetry_ingest_dlq d
           where d.source_event_key = i.source_event_key and d.tenant_id = i.tenant_id
             and d.source_project_ref = 'btvrtxdizqsqrzdsgvsj' and d.source_env_key = 'dev'
         ) as dlq_seen
  from context
  cross join valid
  join input i on context.full_read and valid.well_formed
  left join public.ops_telemetry_ingested_keys k on k.source_event_key = i.source_event_key
  cross join lateral (
    select count(*) as total, count(*) filter (
      where t.tenant_id = i.tenant_id and t.source_project_ref = 'btvrtxdizqsqrzdsgvsj'
        and t.source_env_key = 'dev' and t.domain = k.domain and t.retention_tier = k.retention_tier
        and encode(pg_catalog.sha256(convert_to(t.payload::text, 'UTF8')), 'hex') = i.payload_sha256
        and encode(pg_catalog.sha256(convert_to(jsonb_build_array(
          t.domain, t.source_table, t.source_row_id, t.source_app_id, t.event_type,
          to_char(t.occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
        )::text, 'UTF8')), 'hex') = i.logical_group_sha256
    ) as exact
    from (
      select tenant_id, source_project_ref, source_env_key, domain, retention_tier,
             payload, source_table, source_row_id, source_app_id, event_type, occurred_at
      from public.ops_telemetry_events_hot where source_event_key = i.source_event_key
      union all
      select tenant_id, source_project_ref, source_env_key, domain, retention_tier,
             payload, source_table, source_row_id, source_app_id, event_type, occurred_at
      from public.ops_telemetry_events_cold where source_event_key = i.source_event_key
    ) t
  ) e
), results as (
  select ordinal, key_unexpired, dlq_seen,
         case
           when key_matches and event_count = 1 and matching_event_count = 1 then 'confirmed'
           when (key_found and not key_matches) or event_count > 0 then 'conflict'
           when key_matches then 'key_only'
           when dlq_seen then 'dlq_only'
           else 'no_retained_evidence'
         end as evidence
  from evidence
)
select context.full_read, valid.well_formed, (select count(*) from input) as expected_count,
       coalesce((select jsonb_agg(r order by ordinal) from results r), '[]'::jsonb) as rows
from context cross join valid;
