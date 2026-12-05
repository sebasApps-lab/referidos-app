-- Future authorized inspection, only on Referidos OPS ymhaveuksdzlfuecvkmx.
-- Inspect schedules and outcomes without reading command text or response bodies.
select j.jobid, j.jobname, j.active, j.schedule,
       pg_catalog.current_setting('cron.timezone', true) as timezone,
       r.status as last_status, r.end_time as last_finished_at
from cron.job j
left join lateral (
  select status, end_time from cron.job_run_details
  where jobid = j.jobid
  order by runid desc limit 1
) r on true
where pg_catalog.current_setting('transaction_read_only') = 'on'
  and j.command ~ 'ops_telemetry_(rollover_hot_to_cold|purge_expired)[[:space:]]*\('
order by j.jobid;
