-- Execute on DEV btvrtxdizqsqrzdsgvsj with --read-only.
-- Check effective permissions without invoking the RPCs or reading stored settings.
with routines as (
  select p.oid, p.proname, p.prosecdef,
         pg_catalog.pg_get_function_identity_arguments(p.oid) as arguments
  from pg_catalog.pg_proc p
  join pg_catalog.pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and p.proname in
    ('ops_sync_claim_outbox', 'ops_sync_cleanup', 'ops_sync_trigger_cold_dispatch')
), roles as (
  select oid, rolname from pg_catalog.pg_roles
  where rolname in ('anon', 'authenticated', 'service_role')
), permissions as (
  select p.proname, p.arguments, p.prosecdef, r.rolname,
         pg_catalog.has_function_privilege(r.oid, p.oid, 'EXECUTE') as can_execute
  from routines p cross join roles r
)
select current_user as read_role,
       pg_catalog.current_setting('transaction_read_only') as read_only,
       (select attnotnull from pg_catalog.pg_attribute
        where attrelid = 'public.ops_sync_outbox'::regclass
          and attname = 'next_retry_at' and not attisdropped) as next_retry_not_null,
       (select pg_catalog.jsonb_agg(p order by p.proname, p.arguments, p.rolname)
        from permissions p) as rpc_permissions;
