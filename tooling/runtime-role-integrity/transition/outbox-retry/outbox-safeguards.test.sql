-- Synthetic rows, real PostgreSQL. Run only via tests/run-local.ps1 -OutboxOnly.
do $$
begin
  if current_database() <> 'runtime_outbox_fixture' or inet_server_addr() is distinct from '127.0.0.1'::inet then
    raise exception 'isolated loopback database required';
  end if;
end;
$$;

create role anon;
create role authenticated;
create role service_role bypassrls;
create schema auth;
create function auth.uid() returns uuid language sql as 'select null::uuid';
create function public.is_admin() returns boolean language sql as 'select false';
create function public.touch_updated_at() returns trigger language plpgsql as $$
begin new.updated_at := now(); return new; end; $$;
create table public.tenants (id uuid primary key, name text, created_at timestamptz default now());
insert into public.tenants (id,name) values ('00000000-0000-4000-8000-000000000001','Fixture');
create extension dblink;

\i :legacy_outbox
\i :legacy_config

-- Reproduce the effective public entry points and permissive table grants.
grant insert,update,delete on public.ops_sync_outbox to anon, authenticated;
do $$
begin
  if not has_function_privilege('anon', 'public.ops_sync_claim_outbox(integer)', 'EXECUTE')
     or not has_function_privilege('authenticated', 'public.ops_sync_cleanup(integer,integer,integer,integer,integer,integer)', 'EXECUTE')
     or not has_function_privilege('anon', 'public.ops_sync_trigger_cold_dispatch()', 'EXECUTE') then
    raise exception 'missing legacy exposure in fixture';
  end if;
end;
$$;

insert into public.ops_sync_outbox
  (tenant_id, domain, source_table, source_row_id, source_event_key, event_type, status, attempts,
   created_at, next_retry_at, last_attempt_at, last_error, sent_at)
select '00000000-0000-4000-8000-000000000001', 'support', 'fixture', status, 'old-' || status, 'fixture',
       status, case when status = 'pending' then 0 else 2300 end,
       now() - interval '5 months', now() - interval '5 months',
       case when status <> 'pending' then now() - interval '5 months' end,
       case when status in ('sending','failed','dead') then 'not_acked_by_ops_ingest' end,
       case when status = 'sent' then now() - interval '5 months' end
from unnest(array['pending','sending','failed','sent','dead']) fixture(status);

begin;
do $$
begin
  if not exists (select 1 from public.ops_sync_claim_outbox(100)
                 where source_event_key = 'old-sending' and attempts = 2301) then
    raise exception 'fixture did not reproduce unsafe stale reclaim';
  end if;
end;
$$;
rollback;

create temp table old_content as select id, to_jsonb(o) as content from public.ops_sync_outbox o;

\ir guarded-dispatch.sql

do $$
begin
  if (select count(*) from public.ops_sync_outbox) <> 5
     or exists (select 1 from public.ops_sync_outbox o join old_content b using(id)
                where o.dispatch_eligible or (to_jsonb(o) - 'dispatch_eligible') <> b.content) then
    raise exception 'migration changed history';
  end if;
end;
$$;

set role anon;
do $$
begin
  begin perform public.ops_sync_claim_outbox(1,1); raise exception 'anon claim admitted';
  exception when insufficient_privilege then null; end;
  begin perform public.ops_sync_trigger_cold_dispatch(); raise exception 'anon dispatch admitted';
  exception when insufficient_privilege then null; end;
end;
$$;
reset role;

set role authenticated;
do $$
begin
  begin perform public.ops_sync_claim_outbox(1); raise exception 'client legacy claim admitted';
  exception when insufficient_privilege then null; end;
  begin perform public.ops_sync_cleanup(); raise exception 'client cleanup admitted';
  exception when insufficient_privilege then null; end;
  begin update public.ops_sync_outbox set dispatch_eligible=true where false;
    raise exception 'client direct write admitted';
  exception when insufficient_privilege then null; end;
  begin perform cron_token from public.ops_sync_runtime_config; raise exception 'client token read admitted';
  exception when insufficient_privilege then null; end;
end;
$$;
reset role;

set role service_role;
do $$
begin
  begin perform public.ops_sync_claim_outbox(1); raise exception 'machine on old protocol admitted';
  exception when sqlstate '55000' then null; end;
  begin perform public.ops_sync_claim_outbox(1,999); raise exception 'invalid protocol admitted';
  exception when invalid_parameter_value then null; end;
  perform public.ops_sync_enqueue(
    '00000000-0000-4000-8000-000000000001', 'support', 'fixture', 'paused', 'paused-enqueue',
    'fixture', 'fixture', now(), 'short', '{}'::jsonb
  );
  if exists (select 1 from public.ops_sync_claim_outbox(100,1)) then
    raise exception 'backlog or paused producer entry reclaimed';
  end if;
  perform public.ops_sync_cleanup();
  if (select count(*) from public.ops_sync_outbox) <> 6 then raise exception 'retention lost held evidence'; end if;
end;
$$;
reset role;

-- A postgres-owned cron can still call the existing signatures. The fixture
-- has no pg_net extension, so this is a local no-network branch.
select public.ops_sync_trigger_cold_dispatch() is null as cron_entrypoint_works;
select public.ops_sync_cleanup() ? 'failed_deleted' as cleanup_entrypoint_works;
alter table public.ops_sync_outbox alter column dispatch_eligible set default true;

insert into public.ops_sync_outbox
  (tenant_id, domain, source_table, source_row_id, source_event_key, event_type, status, attempts,
   created_at, next_retry_at, last_attempt_at, last_error, sent_at)
select '00000000-0000-4000-8000-000000000001', 'support', 'fixture', label, label, 'fixture', status,
       attempts, t, t, t, reason, case when status='sent' then t end
from (values
  ('fresh-pending','pending',0,now()-interval '1 minute',null),
  ('explicit-reject','failed',7,now()-interval '1 minute','ops_ingest_rejected'),
  ('clock-expired-in-flight','sending',6,now()-interval '2 months','ops_delivery_unknown'),
  ('ambiguous-failed','failed',1,now()-interval '2 months','old_failure'),
  ('confirmed-expired','sent',1,now()-interval '2 months',null),
  ('explicit-terminal','dead',8,now()-interval '2 months','ops_ingest_rejected')
) f(label,status,attempts,t,reason);

set role service_role;
do $$
declare claimed text[];
begin
  select array_agg(source_event_key order by source_event_key) into claimed
    from public.ops_sync_claim_outbox(100,1);
  if claimed is distinct from array['explicit-reject','fresh-pending']::text[] then
    raise exception 'wrong rows selected: %', claimed;
  end if;
  if exists (select 1 from public.ops_sync_claim_outbox(100,1)) then raise exception 'claim repeated'; end if;
  if (select attempts from public.ops_sync_outbox where source_event_key='explicit-reject') <> 8 then
    raise exception 'retry generation not advanced';
  end if;
  perform public.ops_sync_cleanup();
  if exists (select 1 from public.ops_sync_outbox where source_event_key in ('confirmed-expired','explicit-terminal'))
     or (select count(*) from public.ops_sync_outbox where source_event_key in (
       'old-sending','ambiguous-failed','clock-expired-in-flight','old-dead','old-sent')) <> 5 then
    raise exception 'cleanup dropped unknown evidence or failed to retain expected policy';
  end if;
end;
$$;
reset role;

insert into public.ops_sync_outbox (tenant_id,domain,source_table,source_row_id,source_event_key,event_type,created_at)
values
  ('00000000-0000-4000-8000-000000000001','support','fixture','parallel-1','parallel-1','fixture',now()-interval '2 seconds'),
  ('00000000-0000-4000-8000-000000000001','support','fixture','parallel-2','parallel-2','fixture',now()-interval '1 second');

do $$
declare remote_claim text; local_claim text;
begin
  perform dblink_connect('parallel_claim', format(
    'hostaddr=127.0.0.1 port=%s dbname=runtime_outbox_fixture user=postgres',
    current_setting('port')
  ));
  perform dblink_exec('parallel_claim','begin');
  select key into remote_claim from dblink('parallel_claim',
    'select source_event_key from public.ops_sync_claim_outbox(1,1)') as r(key text);
  select source_event_key into local_claim from public.ops_sync_claim_outbox(1,1);
  if remote_claim is distinct from 'parallel-1' or local_claim is distinct from 'parallel-2' then
    raise exception 'simultaneous claims did not stay disjoint';
  end if;
  perform dblink_exec('parallel_claim','commit');
  perform dblink_disconnect('parallel_claim');
end;
$$;
select 'PASS real PostgreSQL outbox state, ACL, retention and concurrent claims' as result;
