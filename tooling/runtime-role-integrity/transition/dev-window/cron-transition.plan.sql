-- Propuesta para una futura ventana autorizada de DEV btvrtxdizqsqrzdsgvsj.
-- Confirmar el destino por fuera de SQL y renovar la comparación de inventario.
-- Elegir un modo sólo tras aprobar sus condiciones en README.md.
begin;
set local lock_timeout = '3s';
set local statement_timeout = '10s';

do $$
declare
  operation text := 'review';
  plan record;
  spec record;
  actual cron.job%rowtype;
  outbox_held boolean;
begin
  select * into plan
  from (values
    ('pause',                       array[1,5,6,7], array[1,5,6,7], false, false),
    ('restore-dispatch',            array[]::integer[], array[5,7], true,  false),
    ('restore-retention',           array[5,7],     array[1,6],     true,  false),
    ('rehold-dispatch',              array[5,7],     array[5,7],     false, false),
    ('pause-outbox',                array[1,5,6,7], array[5,6],     false, false),
    ('pause-integral',              array[1,7],     array[1,7],     false, true),
    ('restore-integral-dispatch',   array[]::integer[], array[7],   true,  true),
    ('restore-integral-retention',  array[7],       array[1],       true,  true),
    ('rehold-integral-dispatch',    array[7],       array[7],       false, true)
  ) as modes(name, active_before, change_ids, next_active, requires_hold)
  where modes.name = operation;
  if not found then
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

  select exists (
    select 1 from pg_catalog.pg_constraint
    where conrelid = 'public.ops_sync_outbox'::regclass
      and conname = 'ops_sync_outbox_containment_ineligible'
  ) into outbox_held;
  if outbox_held is distinct from plan.requires_hold then
    raise exception 'Cron transition conflicts with outbox containment';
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
    if actual.jobname is distinct from spec.jobname
       or actual.schedule is distinct from spec.schedule
       or actual.database is distinct from 'postgres'
       or actual.username is distinct from 'postgres'
       or pg_catalog.md5(actual.command) is distinct from spec.command_fingerprint
       or actual.active is distinct from (spec.jobid = any(plan.active_before)) then
      raise exception 'Cron state changed for job %', spec.jobid;
    end if;
  end loop;

  if exists (
    select 1 from cron.job_run_details
    where jobid = any(plan.change_ids)
      and (status is null or status not in ('succeeded', 'failed'))
  ) then
    raise exception 'A scoped job is still running or has an unknown result';
  end if;

  for spec in select unnest(plan.change_ids) as jobid
  loop
    perform cron.alter_job(job_id := spec.jobid, active := plan.next_active);
  end loop;
end
$$;

commit;
