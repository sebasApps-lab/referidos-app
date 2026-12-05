-- Supabase CLI: --read-only --remote=btvrtxdizqsqrzdsgvsj
with expected(jobname, routine) as (
  values
    ('support_cleanup_daily', 'support_cleanup'),
    ('ops_sync_cold_dispatch_q3h', 'ops_sync_trigger_cold_dispatch'),
    ('ops_sync_cleanup_daily', 'ops_sync_cleanup'),
    ('support_macros_cold_sync_3h', 'support_macros_trigger_cold_dispatch')
),
jobs as (
  select j.jobid, j.jobname, j.schedule, j.active, j.database, j.username,
         e.routine,
         pg_catalog.strpos(j.command, e.routine || '(') > 0 as expected_routine,
         pg_catalog.md5(j.command) as command_fingerprint
  from cron.job j
  join expected e on e.jobname = j.jobname
)
select
  pg_catalog.now() as captured_at,
  current_user as read_role,
  pg_catalog.current_setting('transaction_read_only') as read_only,
  pg_catalog.current_setting('cron.timezone', true) as scheduler_timezone,
  pg_catalog.current_setting('cron.log_run', true) as logging_enabled,
  (select extversion from pg_catalog.pg_extension where extname = 'pg_cron') as cron_version,
  pg_catalog.has_function_privilege('postgres', 'cron.alter_job(bigint,text,text,text,text,boolean)', 'EXECUTE')
    as postgres_can_alter_job,
  (select count(*) from cron.job) as visible_jobs,
  (select count(*) from cron.job where active) as visible_active_jobs,
  coalesce((
    select pg_catalog.jsonb_agg(pg_catalog.to_jsonb(j) ||
      pg_catalog.jsonb_build_object(
        'nonterminal', (select count(*) from cron.job_run_details r
          where r.jobid = j.jobid and r.status not in ('succeeded', 'failed')),
        'recent', coalesce((
          select pg_catalog.jsonb_agg(pg_catalog.to_jsonb(r) order by r.runid desc)
          from (
            select h.runid, h.status, h.start_time, h.end_time
            from cron.job_run_details h
            where h.jobid = j.jobid
            order by h.runid desc
            limit 3
          ) r
        ), '[]'::jsonb)
      ) order by j.jobid)
    from jobs j
  ), '[]'::jsonb) as jobs,
  coalesce((
    select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'jobid', j.jobid, 'jobname', j.jobname, 'active', j.active, 'schedule', j.schedule,
      'database', j.database, 'username', j.username,
      'mentions_net_or_http', j.command ~* '(net[.]http|https?://)',
      'last_finished_at', (select max(r.end_time) from cron.job_run_details r where r.jobid = j.jobid)
    ) order by j.jobid)
    from cron.job j
    where not exists (select 1 from expected e where e.jobname = j.jobname)
  ), '[]'::jsonb) as other_visible_jobs;
