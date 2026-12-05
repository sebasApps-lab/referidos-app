-- Read-only catalog capture for a separately authorized OPS session. Keep the output private.
with t as (
  select c.*, n.nspname from pg_class c join pg_namespace n on n.oid=c.relnamespace
  where n.nspname='public' and c.relkind='r' and c.relname in (
    'ops_telemetry_retention_policies','ops_telemetry_ingested_keys','ops_telemetry_events_hot',
    'ops_telemetry_events_cold','ops_telemetry_ingest_dlq','ops_telemetry_ingest_dlq_purge_groups'
  )
), relevant as (
  select p.oid, p.proname, p.proowner, p.proacl, p.prosecdef, n.nspname, p.oid::regprocedure::text as signature
  from pg_proc p join pg_namespace n on n.oid=p.pronamespace
  where n.nspname='public' and (p.proname in (
    'ops_telemetry_ingest_batch','ops_telemetry_policy_days','ops_telemetry_key_expires_at',
    'ops_telemetry_hot_expires_at','ops_telemetry_cold_expires_at',
    'ops_telemetry_purge_expired','ops_telemetry_rollover_hot_to_cold','ops_telemetry_next_purge_at',
    'ops_telemetry_ingest_dlq_summary_for_next_purge','ops_telemetry_ingest_dlq_groups_for_next_purge',
    'ops_telemetry_ingest_dlq_events_for_next_purge','ops_telemetry_ingest_dlq_purge_group_key'
  ) or p.oid in (
    select tgfoid from pg_trigger tr join t on t.oid=tr.tgrelid where not tr.tgisinternal
  ))
), functions as (
  select r.*, pg_get_functiondef(r.oid) as definition
  from relevant r
), roles as (
  select oid, rolname from pg_roles where rolname in ('anon','authenticated','service_role')
), rpcs as (
  select f.proname, f.signature, f.nspname, pg_get_userbyid(f.proowner) as owner, f.prosecdef,
         encode(sha256(convert_to(f.definition,'UTF8')),'hex') as sha256,
         case when f.definition !~* $rx$(sb_secret_[a-z0-9_-]{16,}|sbp_[a-z0-9_-]{16,}|ghp_[a-z0-9_]{16,}|-----BEGIN[^\r\n]*PRIVATE KEY-----|eyJ[0-9a-z_-]{12,}\.[0-9a-z_-]{12,}\.[0-9a-z_-]{12,}|postgres(ql)?://[^\r\n /]+:[^\r\n /]+@)$rx$
         then f.definition end as definition,
         exists(select 1 from aclexplode(coalesce(f.proacl, acldefault('f', f.proowner))) k
           where k.grantee=0 and k.privilege_type='EXECUTE') as public_execute,
         (select jsonb_object_agg(r.rolname,has_function_privilege(r.oid,f.oid,'EXECUTE')) from roles r) as effective_execute
  from functions f
), tables as (
  select t.relname as name, t.nspname, pg_get_userbyid(t.relowner) as owner, t.relrowsecurity as rls, t.relforcerowsecurity as force_rls,
    (select jsonb_agg(jsonb_build_object(
      'name',attname,'type',format_type(a.atttypid,a.atttypmod),'not_null',attnotnull,
      'default', pg_get_expr(d.adbin,d.adrelid),'identity',a.attidentity,'generated',a.attgenerated
    ) order by attnum) from pg_attribute a
     left join pg_attrdef d on d.adrelid=a.attrelid and d.adnum=a.attnum
     where a.attrelid=t.oid and a.attnum>0 and not a.attisdropped) as columns,
    (select jsonb_agg(jsonb_build_object('name',conname,'type',contype,'definition',pg_get_constraintdef(c.oid)) order by conname)
     from pg_constraint c where c.conrelid=t.oid) as constraints,
    (select jsonb_agg(pg_get_indexdef(i.indexrelid) order by i.indexrelid)
     from pg_index i where i.indrelid=t.oid and not exists(select 1 from pg_constraint c where c.conrelid=t.oid and c.conindid=i.indexrelid)) as indexes,
    (select jsonb_agg(jsonb_build_object('name',tr.tgname,'state',tr.tgenabled,'definition',pg_get_triggerdef(tr.oid)) order by tr.tgname)
     from pg_trigger tr where tr.tgrelid=t.oid and not tr.tgisinternal) as triggers,
    (select jsonb_agg(jsonb_build_object('name',pol.polname,'permissive',pol.polpermissive,'command',pol.polcmd,
     'roles',(select array_agg(case when r=0 then 'public' else pg_get_userbyid(r) end) from unnest(pol.polroles) r),
     'using',pg_get_expr(pol.polqual,pol.polrelid),'with_check',pg_get_expr(pol.polwithcheck,pol.polrelid)) order by pol.polname)
     from pg_policy pol where pol.polrelid=t.oid) as policies,
    (select jsonb_object_agg(r.rolname, jsonb_build_object(
      'select',has_table_privilege(r.oid,t.oid,'SELECT'),'insert',has_table_privilege(r.oid,t.oid,'INSERT'),
      'update',has_table_privilege(r.oid,t.oid,'UPDATE'),'delete',has_table_privilege(r.oid,t.oid,'DELETE')
    )) from roles r) as effective_table_access
  from t
)
select current_user as reader, current_setting('transaction_read_only') as read_only,
       current_setting('server_version') as server_version,
       now() as captured_at,
       (select jsonb_agg(t order by t.name) from tables t) as tables,
       (select jsonb_agg(r order by r.signature) from rpcs r) as functions,
       (select jsonb_agg(v order by v.domain,v.retention_tier) from (
          select domain,retention_tier,hot_ttl_days,cold_ttl_days,key_ttl_days
          from public.ops_telemetry_retention_policies
       ) v) as retention,
       (select jsonb_agg(jsonb_build_object(
          'jobid',jobid,'name',jobname,'owner',username,'active',active,
          'matches_expected',command ~ '^[[:space:]]*select[[:space:]]+public[.]ops_telemetry_'
        ) order by jobid) from cron.job where jobname in ('ops_telemetry_rollover_q15m','ops_telemetry_purge_daily')) as telemetry_cron;
