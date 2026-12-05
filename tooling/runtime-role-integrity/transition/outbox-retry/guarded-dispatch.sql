-- Candidate for a separately authorized DEV window, after route-level drain.
-- Keep outside supabase/migrations. No outbox rows are updated or deleted here.
begin;

set local lock_timeout = '3s';

-- Old rows and new rows produced during the pause stay excluded until reviewed.
alter table public.ops_sync_outbox
  add column dispatch_eligible boolean not null default false;

-- Keep the old signature closed while callers of the previous Edge version drain.
create or replace function public.ops_sync_claim_outbox(p_limit integer default 200)
returns setof public.ops_sync_outbox
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  raise exception 'guarded outbox dispatch required' using errcode = '55000';
end;
$$;

create function public.ops_sync_claim_outbox(p_limit integer, p_safe_protocol integer)
returns setof public.ops_sync_outbox
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if p_safe_protocol is distinct from 1 then
    raise exception 'unrecognized outbox protocol' using errcode = '22023';
  end if;
  return query
  with target as (
    select o.id
    from public.ops_sync_outbox o
    where o.dispatch_eligible
      and o.next_retry_at <= now()
      and (
        (o.status = 'pending' and o.attempts = 0)
        or (o.status = 'failed' and o.attempts between 1 and 7
          and o.last_error in ('ops_ingest_rejected', 'ops_non_delivery_verified'))
      )
    order by o.created_at, o.id
    limit greatest(1, least(coalesce(p_limit, 200), 1000))
    for update skip locked
  )
  update public.ops_sync_outbox o
  set status = 'sending',
      attempts = o.attempts + 1,
      last_attempt_at = now(),
      updated_at = now()
  from target t
  where o.id = t.id
  returning o.*;
end;
$$;

create or replace function public.ops_sync_cleanup(
  p_observability_sent_days integer default 7,
  p_support_sent_days integer default 30,
  p_prelaunch_analytics_sent_days integer default 14,
  p_prelaunch_waitlist_sent_days integer default 45,
  p_failed_days integer default 30,
  p_dead_days integer default 45
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_obs_sent integer := 0;
  v_support_sent integer := 0;
  v_analytics_sent integer := 0;
  v_waitlist_sent integer := 0;
  v_failed integer := 0;
  v_dead integer := 0;
begin
  with deleted as (
    delete from public.ops_sync_outbox o
    where o.dispatch_eligible and o.status = 'sent'
      and (
        (o.domain = 'observability' and coalesce(o.sent_at, o.created_at) < now() - make_interval(days => greatest(1, coalesce(p_observability_sent_days, 7))))
        or (o.domain = 'support' and coalesce(o.sent_at, o.created_at) < now() - make_interval(days => greatest(1, coalesce(p_support_sent_days, 30))))
        or (o.domain = 'prelaunch_analytics' and coalesce(o.sent_at, o.created_at) < now() - make_interval(days => greatest(1, coalesce(p_prelaunch_analytics_sent_days, 14))))
        or (o.domain = 'prelaunch_waitlist' and coalesce(o.sent_at, o.created_at) < now() - make_interval(days => greatest(1, coalesce(p_prelaunch_waitlist_sent_days, 45))))
      )
    returning domain
  )
  select
    count(*) filter (where domain = 'observability')::integer,
    count(*) filter (where domain = 'support')::integer,
    count(*) filter (where domain = 'prelaunch_analytics')::integer,
    count(*) filter (where domain = 'prelaunch_waitlist')::integer
  into v_obs_sent, v_support_sent, v_analytics_sent, v_waitlist_sent
  from deleted;

  delete from public.ops_sync_outbox o
  where o.dispatch_eligible and o.status = 'failed'
    and o.last_error in ('ops_ingest_rejected', 'ops_non_delivery_verified')
    and coalesce(o.last_attempt_at, o.created_at) < now() - make_interval(days => greatest(1, coalesce(p_failed_days, 30)));
  get diagnostics v_failed = row_count;

  delete from public.ops_sync_outbox o
  where o.dispatch_eligible and o.status = 'dead'
    and o.last_error in ('ops_ingest_rejected', 'ops_non_delivery_verified')
    and coalesce(o.last_attempt_at, o.created_at) < now() - make_interval(days => greatest(1, coalesce(p_dead_days, 45)));
  get diagnostics v_dead = row_count;

  return jsonb_build_object(
    'sent_observability_deleted', v_obs_sent,
    'sent_support_deleted', v_support_sent,
    'sent_prelaunch_analytics_deleted', v_analytics_sent,
    'sent_prelaunch_waitlist_deleted', v_waitlist_sent,
    'failed_deleted', v_failed,
    'dead_deleted', v_dead
  );
end;
$$;

-- Outbox subset of the client ACL closure in the runtime security migration.
-- A client must not enqueue arbitrary eligible rows or modify the cron token/URL.
revoke all on public.ops_sync_runtime_config from public, anon, authenticated;
revoke insert, update, delete, truncate on public.ops_sync_outbox from public, anon, authenticated;

do $$
declare
  routine regprocedure;
  signatures regprocedure[] := array[
    'public.ops_sync_claim_outbox(integer)'::regprocedure,
    'public.ops_sync_claim_outbox(integer,integer)'::regprocedure,
    'public.ops_sync_trigger_cold_dispatch()'::regprocedure,
    'public.ops_sync_cleanup(integer,integer,integer,integer,integer,integer)'::regprocedure,
    'public.ops_sync_enqueue(uuid,text,text,text,text,text,text,timestamp with time zone,text,jsonb)'::regprocedure,
    'public.ops_sync_upsert_runtime_config(text,text,boolean,text)'::regprocedure
  ];
  is_public boolean;
begin
  for routine in
    select p.oid::regprocedure
    from pg_catalog.pg_proc p
    join pg_catalog.pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prokind = 'f' and p.proname in (
      'ops_sync_claim_outbox', 'ops_sync_trigger_cold_dispatch', 'ops_sync_cleanup',
      'ops_sync_enqueue', 'ops_sync_upsert_runtime_config'
    )
  loop
    if not (routine = any(signatures)) then
      raise exception 'unexpected outbox overload: %', routine;
    end if;
    execute format('revoke execute on function %s from public, anon, authenticated', routine);
    execute format('grant execute on function %s to service_role', routine);
    select exists (
      select 1 from pg_catalog.pg_proc p,
        lateral pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) acl
      where p.oid = routine::oid and acl.grantee = 0 and acl.privilege_type = 'EXECUTE'
    ) into is_public;
    if is_public or pg_catalog.has_function_privilege('anon', routine::oid, 'EXECUTE')
      or pg_catalog.has_function_privilege('authenticated', routine::oid, 'EXECUTE')
      or not pg_catalog.has_function_privilege('service_role', routine::oid, 'EXECUTE') then
      raise exception 'unexpected effective outbox RPC ACL: %', routine;
    end if;
  end loop;

  if exists (
    select 1 from unnest(array['anon', 'authenticated']) client(role_name)
    where pg_catalog.has_any_column_privilege(role_name, 'public.ops_sync_outbox', 'INSERT, UPDATE')
       or pg_catalog.has_table_privilege(role_name, 'public.ops_sync_outbox', 'DELETE, TRUNCATE')
       or pg_catalog.has_any_column_privilege(role_name, 'public.ops_sync_runtime_config', 'SELECT, INSERT, UPDATE')
       or pg_catalog.has_table_privilege(role_name, 'public.ops_sync_runtime_config', 'DELETE, TRUNCATE')
  ) then
    raise exception 'unexpected effective client outbox table ACL';
  end if;
end;
$$;

commit;
