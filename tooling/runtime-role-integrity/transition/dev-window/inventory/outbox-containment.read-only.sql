-- Post-cut catalogue check. Run in a read-only transaction after adding dispatch_eligible.
with rpc as (
  select p.*, p.oid::regprocedure::text as signature
  from pg_catalog.pg_proc p
  where p.pronamespace='public'::regnamespace and p.proname in (
    'ops_sync_claim_outbox','ops_sync_cleanup','ops_sync_trigger_cold_dispatch',
    'ops_sync_enqueue','ops_sync_upsert_runtime_config'
  )
), acl as (
  select signature, pg_catalog.pg_get_userbyid(proowner) as owner,
    pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.pg_get_functiondef(oid),'UTF8')),'hex') as sha256,
    exists (
      select 1 from pg_catalog.aclexplode(coalesce(proacl,pg_catalog.acldefault('f',proowner)))
      where grantee=0 and privilege_type='EXECUTE'
    ) as public_execute,
    pg_catalog.has_function_privilege('anon',oid,'EXECUTE') as anon_execute,
    pg_catalog.has_function_privilege('authenticated',oid,'EXECUTE') as authenticated_execute,
    pg_catalog.has_function_privilege('service_role',oid,'EXECUTE') as service_role_execute
  from rpc
), clients as (
  select array_agg(role_name order by role_name) filter (
    where pg_catalog.has_any_column_privilege(role_name,'public.ops_sync_outbox','INSERT, UPDATE')
       or pg_catalog.has_table_privilege(role_name,'public.ops_sync_outbox','DELETE, TRUNCATE')
       or pg_catalog.has_any_column_privilege(role_name,'public.ops_sync_runtime_config','SELECT, INSERT, UPDATE')
       or pg_catalog.has_table_privilege(role_name,'public.ops_sync_runtime_config','DELETE, TRUNCATE')
  ) as unexpected_access
  from unnest(array['anon','authenticated']) as r(role_name)
)
select current_user as reader, current_setting('transaction_read_only') as read_only,
       pg_catalog.row_security_active('public.ops_sync_outbox'::regclass) as rows_filtered_by_rls,
       (select pg_get_expr(d.adbin,d.adrelid)
        from pg_attribute a join pg_attrdef d on d.adrelid=a.attrelid and d.adnum=a.attnum
        where a.attrelid='public.ops_sync_outbox'::regclass and a.attname='dispatch_eligible'
          and a.attnotnull and not a.attisdropped) as eligibility_default,
       (select pg_get_constraintdef(oid) from pg_constraint
        where conrelid='public.ops_sync_outbox'::regclass
          and conname='ops_sync_outbox_containment_ineligible' and convalidated) as eligibility_constraint,
       (select jsonb_agg(jsonb_build_object('name',tgname,'enabled',tgenabled,'definition',pg_get_triggerdef(oid)) order by tgname)
        from pg_trigger where tgrelid='public.ops_sync_outbox'::regclass and tgname in (
          'trg_ops_sync_outbox_containment_delete','trg_ops_sync_outbox_containment_truncate'
        )) as removal_guards,
       (select btrim(prosrc,E' \t\r\n') = 'select null::bigint'
        from rpc where proname='ops_sync_trigger_cold_dispatch' and pronargs=0)
          as cold_trigger_inert,
       (select jsonb_agg(a order by signature) from acl a) as rpc_acl,
       (select unexpected_access from clients) as unexpected_client_table_roles,
       (select jsonb_agg(jsonb_build_object('id',jobid,'active',active,'schedule',schedule,'owner',username,
                                          'command_md5',pg_catalog.md5(command)) order by jobid)
        from cron.job where jobid in (5,6)) as outbox_jobs,
       (select count(*) from public.ops_sync_outbox where dispatch_eligible) as eligible_rows,
       (select max(last_attempt_at) from public.ops_sync_outbox) as last_claim_at,
       now() as observed_at;
