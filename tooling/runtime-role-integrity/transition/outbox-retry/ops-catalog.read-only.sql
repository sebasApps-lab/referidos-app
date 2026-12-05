-- Future authorized inspection, only on Referidos OPS ymhaveuksdzlfuecvkmx.
-- Use a read-only connection. No RPC body, cron command or event data is exported.
with expected(signature) as (
  values
    ('public.ops_telemetry_ingest_batch(text,text,text,text,text,jsonb)'),
    ('public.ops_telemetry_policy_days(text,text)'),
    ('public.ops_telemetry_key_expires_at(text,text,timestamp with time zone)'),
    ('public.trg_ops_telemetry_ingested_keys_expiry()'),
    ('public.ops_telemetry_rollover_hot_to_cold(integer)'),
    ('public.ops_telemetry_purge_expired()')
), routines as (
  select e.signature, p.oid is not null as present, p.prosecdef as security_definer,
         pg_catalog.pg_get_userbyid(p.proowner) as owner,
         encode(pg_catalog.sha256(convert_to(pg_catalog.pg_get_functiondef(p.oid), 'UTF8')), 'hex') as definition_sha256,
         p.prosrc ~* '(^|[^a-z0-9_])raw_event([^a-z0-9_]|$)' as references_raw_event,
         pg_catalog.has_function_privilege('anon', p.oid, 'EXECUTE') as anon_execute,
         pg_catalog.has_function_privilege('authenticated', p.oid, 'EXECUTE') as authenticated_execute,
         pg_catalog.has_function_privilege('service_role', p.oid, 'EXECUTE') as service_execute
  from expected e
  left join pg_catalog.pg_proc p on p.oid = pg_catalog.to_regprocedure(e.signature)
), relations(name) as (
  values ('ops_telemetry_ingested_keys'), ('ops_telemetry_events_hot'),
         ('ops_telemetry_events_cold'), ('ops_telemetry_ingest_dlq'), ('ops_telemetry_retention_policies')
), access as (
  select r.name, c.oid is not null as present, c.relrowsecurity as rls_enabled,
         pg_catalog.row_security_active(c.oid) as rls_active_for_reader,
         pg_catalog.has_table_privilege(c.oid, 'SELECT') as reader_can_select
  from relations r
  left join pg_catalog.pg_class c on c.oid = pg_catalog.to_regclass('public.' || r.name)
), constraints as (
  select c.conrelid::regclass::text as relation, c.conname, pg_catalog.pg_get_constraintdef(c.oid) as definition
  from pg_catalog.pg_constraint c
  where c.conrelid in (select pg_catalog.to_regclass('public.' || name) from relations)
    and c.contype in ('p', 'u', 'f')
), triggers as (
  select t.tgrelid::regclass::text as relation, t.tgname, t.tgenabled,
         t.tgfoid::regprocedure::text as routine
  from pg_catalog.pg_trigger t
  where t.tgrelid in (select pg_catalog.to_regclass('public.' || name) from relations)
    and not t.tgisinternal
)
select current_user as reader,
       pg_catalog.current_setting('transaction_read_only') = 'on' as read_only,
       (select jsonb_agg(o order by o.signature) from routines o) as routines,
       (select jsonb_agg(o order by o.name) from access o) as access,
       (select jsonb_agg(o order by o.relation, o.conname) from constraints o) as constraints,
       (select jsonb_agg(o order by o.relation, o.tgname) from triggers o) as triggers,
       exists (
         select 1 from pg_catalog.pg_attribute
         where attrelid = pg_catalog.to_regclass('public.ops_telemetry_ingest_dlq')
           and attname = 'raw_event' and not attisdropped
       ) as dlq_has_raw_event,
       (
         select jsonb_agg(p order by p.domain, p.retention_tier) from (
           select domain, retention_tier, hot_ttl_days, cold_ttl_days, key_ttl_days
           from public.ops_telemetry_retention_policies
           where domain in ('observability', 'support', 'prelaunch_analytics', 'prelaunch_waitlist')
         ) p
       ) as retention_days;
