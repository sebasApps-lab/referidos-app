-- Compare before and after the approved pause. Output only matched IDs.
with routes(path) as (
  values ('ops-telemetry-sync-dispatch'), ('ops-support-macros-sync-dispatch'),
         ('ops-support-apps-sync-dispatch'), ('versioning-deploy-callback')
)
select r.path as route, q.id, q.timeout_milliseconds
from net.http_request_queue q
join routes r on pg_catalog.split_part(pg_catalog.split_part(q.url, '?', 1), '#', 1)
  = 'https://btvrtxdizqsqrzdsgvsj.supabase.co/functions/v1/' || r.path
order by q.id;
