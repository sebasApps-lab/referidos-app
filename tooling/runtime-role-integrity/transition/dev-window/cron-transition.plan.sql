-- Propuesta para una futura ventana autorizada de DEV btvrtxdizqsqrzdsgvsj.
-- Confirmar el destino por fuera de SQL y renovar la comparación de inventario.
-- Elegir un modo sólo tras aprobar sus condiciones en README.md.
begin;
set local lock_timeout = '3s';
set local statement_timeout = '10s';

do $$
declare
  operation text := 'review';
  spec record;
  actual cron.job%rowtype;
  expected_active boolean;
begin
  if operation not in ('pause', 'restore-dispatch', 'restore-retention', 'rehold-dispatch') then
    raise exception 'Cron transition requires an approved mode';
  end if;
  if current_database() <> 'postgres'
     or current_user <> 'postgres'
     or pg_catalog.current_setting('cron.timezone', true) is distinct from 'GMT'
     or pg_catalog.current_setting('cron.log_run', true) is distinct from 'on'
     or not pg_catalog.pg_try_advisory_xact_lock(20261204, 1) then
    raise exception 'Unexpected cron window context';
  end if;
  if (
    select array_agg(jobid order by jobid) from cron.job where database = current_database()
  ) is distinct from array[1, 3, 4, 5, 6, 7]::bigint[] then
    raise exception 'Visible DEV job inventory changed';
  end if;

  for spec in
    select * from (values
      (1, 'support_cleanup_daily', '0 3 * * *', '8b3705118a2f3eae49e1b9b50bbac972'),
      (5, 'ops_sync_cold_dispatch_q3h', '0 */3 * * *', 'ca3f059577122f84349d67357c49facb'),
      (6, 'ops_sync_cleanup_daily', '40 3 * * *', '60b320b7564370ba19ea854e94dada5b'),
      (7, 'support_macros_cold_sync_3h', '11 */3 * * *', '7ea2d54950f4a3ebb260b2f3f595b76c')
    ) as v(jobid, jobname, schedule, command_fingerprint)
  loop
    select * into strict actual from cron.job where jobid = spec.jobid;
    expected_active := operation = 'pause'
      or (operation in ('restore-retention', 'rehold-dispatch') and spec.jobid in (5, 7));
    if actual.jobname is distinct from spec.jobname
       or actual.schedule is distinct from spec.schedule
       or actual.database is distinct from 'postgres'
       or actual.username is distinct from 'postgres'
       or pg_catalog.md5(actual.command) is distinct from spec.command_fingerprint
       or actual.active is distinct from expected_active then
      raise exception 'Cron state changed for job %', spec.jobid;
    end if;
  end loop;

  if exists (
    select 1 from cron.job_run_details
    where jobid in (1, 5, 6, 7) and status not in ('succeeded', 'failed')
  ) then
    raise exception 'A scoped job is still running or has an unknown result';
  end if;

  case operation
    when 'pause' then
      perform cron.alter_job(job_id := 1, active := false);
      perform cron.alter_job(job_id := 5, active := false);
      perform cron.alter_job(job_id := 6, active := false);
      perform cron.alter_job(job_id := 7, active := false);
    when 'restore-dispatch' then
      perform cron.alter_job(job_id := 5, active := true);
      perform cron.alter_job(job_id := 7, active := true);
    when 'restore-retention' then
      perform cron.alter_job(job_id := 1, active := true);
      perform cron.alter_job(job_id := 6, active := true);
    when 'rehold-dispatch' then
      perform cron.alter_job(job_id := 5, active := false);
      perform cron.alter_job(job_id := 7, active := false);
  end case;
end
$$;

commit;
