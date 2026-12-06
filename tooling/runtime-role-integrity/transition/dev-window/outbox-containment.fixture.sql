-- Run only in the verified disposable cluster created by run-local.ps1.
do $fixture$
begin
  if inet_server_addr() is distinct from '127.0.0.1'::inet
     or to_regnamespace('testkit') is null
     or current_database() <> 'postgres' then
    raise exception 'isolated runtime fixture required';
  end if;
end;
$fixture$;

drop function public.ops_sync_upsert_runtime_config(text,text,boolean,text);
drop table public.ops_sync_runtime_config;
\i :legacy_outbox
\i :legacy_config

grant select, insert, update, delete on public.ops_sync_outbox to anon, authenticated;
create role fixture_outbox_grant;
grant fixture_outbox_grant to authenticated;
grant execute on function public.ops_sync_trigger_cold_dispatch() to fixture_outbox_grant;

-- Model the recorded cron catalogue. No background worker or network is started.
create schema cron;
create table cron.job (
  jobid bigint primary key, jobname text, schedule text, database text,
  username text, command text, active boolean
);
create table cron.job_run_details (jobid bigint, status text);
create function cron.alter_job(job_id bigint, active boolean)
returns void language sql as 'update cron.job set active = $2 where jobid = $1';
insert into cron.job
select jobid, jobname, schedule, current_database(), current_user, command, true
from (values
  (1,'support_cleanup_daily','0 3 * * *','select public.support_cleanup();'),
  (3,'obs_cleanup_daily','15 3 * * *','select 1;'),
  (4,'prelaunch_cleanup_daily','35 3 * * *','select 1;'),
  (5,'ops_sync_cold_dispatch_q3h','0 */3 * * *','select public.ops_sync_trigger_cold_dispatch();'),
  (6,'ops_sync_cleanup_daily','40 3 * * *','select public.ops_sync_cleanup(7, 30, 14, 45, 30, 45);'),
  (7,'support_macros_cold_sync_3h','11 */3 * * *','select public.support_macros_trigger_cold_dispatch();')
) as jobs(jobid, jobname, schedule, command);

insert into public.ops_sync_outbox
  (tenant_id,domain,source_table,source_row_id,source_event_key,event_type,status,attempts,
   created_at,last_attempt_at,next_retry_at,last_error,sent_at)
select '10000000-0000-4000-8000-000000000001','support','fixture',s,'held-' || s,'fixture',s,
       case when s = 'pending' then 0 else 8 end,t,t,t,'ops_ingest_rejected',t
from unnest(array['pending','sending','sent','failed','dead']) as s
cross join (select now() - interval '5 months' as t) as age;

create table testkit.outbox_before_hold as
select id, to_jsonb(o) as row_bytes from public.ops_sync_outbox o;
