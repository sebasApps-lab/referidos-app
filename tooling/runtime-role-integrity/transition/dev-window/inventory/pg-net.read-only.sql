-- Only counts, timeouts and status. Leave request contents untouched.
with queue as (
  select
    case pg_catalog.split_part(pg_catalog.split_part(url, '?', 1), '#', 1)
      when 'https://btvrtxdizqsqrzdsgvsj.supabase.co/functions/v1/ops-telemetry-sync-dispatch'
        then 'ops-telemetry-sync-dispatch'
      when 'https://btvrtxdizqsqrzdsgvsj.supabase.co/functions/v1/ops-support-macros-sync-dispatch'
        then 'ops-support-macros-sync-dispatch'
      when 'https://btvrtxdizqsqrzdsgvsj.supabase.co/functions/v1/ops-support-apps-sync-dispatch'
        then 'ops-support-apps-sync-dispatch'
      when 'https://btvrtxdizqsqrzdsgvsj.supabase.co/functions/v1/versioning-deploy-callback'
        then 'versioning-deploy-callback'
      else 'unattributed'
    end as route,
    count(*) as queued,
    max(timeout_milliseconds) as largest_timeout_ms
  from net.http_request_queue
  group by 1
),
responses as (
  select status_code, timed_out,
         case
           when error_msg is null then 'none'
           when error_msg ~* '(timed out|timeout)' then 'timeout'
           when error_msg ~* '(certificate|ssl|tls)' then 'tls'
           when error_msg ~* '(resolve|dns)' then 'dns'
           when error_msg ~* '(connection|connect)' then 'connection'
           else 'other'
         end as error_class,
         count(*) as responses, max(created) as latest_response
  from net._http_response
  where created >= pg_catalog.now() - interval '6 hours'
  group by 1, 2, 3
)
select pg_catalog.now() as captured_at,
       (select extversion from pg_catalog.pg_extension where extname = 'pg_net') as pg_net_version,
       pg_catalog.current_setting('pg_net.ttl', true) as response_ttl,
       coalesce((select pg_catalog.jsonb_agg(q order by q.route) from queue q), '[]'::jsonb) as queued_by_route,
       coalesce((select pg_catalog.jsonb_agg(r order by r.status_code, r.timed_out, r.error_class) from responses r), '[]'::jsonb)
         as all_retained_responses_by_status;
