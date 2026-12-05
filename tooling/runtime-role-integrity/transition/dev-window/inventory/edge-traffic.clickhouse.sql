-- Supabase Logs SQL, with an explicit interval of at most 24 hours.
-- No bodies, headers, full URLs or user identifiers in the output.
select
  if(log_attributes['request.pathname'] != '',
     log_attributes['request.pathname'], log_attributes['request.path']) as path,
  log_attributes['request.method'] as method,
  toInt32OrNull(log_attributes['response.status_code']) as status,
  count() as invocations,
  max(timestamp) as latest_utc
from logs
where source = 'function_edge_logs'
  and path in (
    '/functions/v1/ops-telemetry-sync-dispatch',
    '/functions/v1/ops-support-macros-sync-dispatch',
    '/functions/v1/ops-support-apps-sync-dispatch',
    '/functions/v1/support-anon-categories',
    '/functions/v1/support-create-thread',
    '/functions/v1/support-create-anon-thread',
    '/functions/v1/support-create-irregular-thread',
    '/functions/v1/versioning-deploy-execute',
    '/functions/v1/versioning-deploy-callback',
    '/functions/v1/versioning-runtime-migrations',
    '/functions/v1/versioning-ops-proxy',
    '/functions/v1/obs-ingest',
    '/functions/v1/obs-release-sync'
  )
group by path, method, status
order by path, method, status
limit 150
