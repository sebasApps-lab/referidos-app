-- Catalog counts on DEV only. No payloads, source identifiers or actor data.
with outbox as (
  select status, count(*) as rows,
         count(*) filter (where status = 'sending'
           and last_attempt_at < pg_catalog.now() - interval '20 minutes') as stale_sending,
         count(*) filter (where status in ('pending', 'failed')
           and next_retry_at <= pg_catalog.now()) as ready_for_worker,
         min(created_at) as oldest,
         max(last_attempt_at) as latest_attempt
  from public.ops_sync_outbox
  group by status
),
sending as (
  select domain, count(*) as rows, min(attempts) as min_attempts, max(attempts) as max_attempts,
         min(last_attempt_at) as earliest_claim, max(last_attempt_at) as latest_claim,
         count(*) filter (where last_error is not null) as with_error_stored
  from public.ops_sync_outbox
  where status = 'sending'
  group by domain
),
requests as (
  select e.env_key, d.status, d.deployment_status,
         count(*) as requests, max(d.updated_at) as latest_update
  from public.version_deploy_requests d
  join public.version_environments e on e.id = d.env_id
  where d.status in ('pending', 'approved') or d.deployment_status = 'started'
  group by e.env_key, d.status, d.deployment_status
)
select pg_catalog.now() as captured_at,
       (select a.attnotnull from pg_catalog.pg_attribute a
         where a.attrelid = 'public.ops_sync_outbox'::regclass
           and a.attname = 'next_retry_at' and not a.attisdropped) as next_retry_at_not_null,
       (select count(*) from public.ops_sync_outbox
         where status = 'sending' and attempts >= 8) as sending_past_dead_limit,
       (select count(*) from public.ops_sync_runtime_config where enabled) as configured_dispatchers,
       (select count(*) from public.ops_sync_runtime_config
         where enabled and pg_catalog.rtrim(runtime_base_url, '/') =
           'https://btvrtxdizqsqrzdsgvsj.supabase.co') as dispatchers_matching_dev_origin,
       (select count(*) from public.version_deploy_requests) as visible_requests,
       pg_catalog.row_security_active('public.version_deploy_requests'::regclass) as request_rls_active_for_reader,
       pg_catalog.row_security_active('public.ops_sync_outbox'::regclass) as outbox_rls_active_for_reader,
       coalesce((select pg_catalog.jsonb_agg(o order by o.status) from outbox o), '[]'::jsonb) as statuses,
       coalesce((select pg_catalog.jsonb_agg(s order by s.domain) from sending s), '[]'::jsonb) as sending_by_domain,
       coalesce((select pg_catalog.jsonb_agg(r order by r.env_key, r.status) from requests r), '[]'::jsonb)
         as visible_nonterminal_versioning;
