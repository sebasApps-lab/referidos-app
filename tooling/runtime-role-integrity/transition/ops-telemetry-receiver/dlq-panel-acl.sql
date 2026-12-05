-- Apply only after verifying each active admin proxy's effective OPS service role.
-- Run in the migrator's transaction.
set local lock_timeout = '3s';
set local statement_timeout = '10s';

do $panel_acl$
declare
  expected record;
  v_function oid;
begin
  if (select count(*) from pg_catalog.pg_proc p
      where p.pronamespace = 'public'::regnamespace
        and p.proname in ('ops_telemetry_ingest_dlq_summary_for_next_purge',
                          'ops_telemetry_ingest_dlq_groups_for_next_purge',
                          'ops_telemetry_ingest_dlq_events_for_next_purge')) <> 3 then
    raise exception 'Unexpected OPS DLQ panel RPC overloads';
  end if;
  for expected in
    select * from (values
      ('public.ops_telemetry_ingest_dlq_summary_for_next_purge()', '60ed51f7323d6b2908c7ce7d19e7e0d36d81d7eae5d568ddb327e3f388b7afc0'),
      ('public.ops_telemetry_ingest_dlq_groups_for_next_purge(integer)', '2ff00c812acdecd038c50122d31a4369acb33cf4049381b15864f105f90dd03e'),
      ('public.ops_telemetry_ingest_dlq_events_for_next_purge(text,integer,integer)', '21c0831b556b332a9ee6c0ba062477b9f722623e19bcdaec927740b92d28f6a7')
    ) as known(signature, sha256)
  loop
    v_function := to_regprocedure(expected.signature);
    if encode(sha256(convert_to(pg_get_functiondef(v_function), 'UTF8')), 'hex') is distinct from expected.sha256 then
      raise exception 'OPS DLQ panel definition changed: %', expected.signature;
    end if;

    execute 'revoke execute on function ' || expected.signature || ' from public, anon, authenticated';
    execute 'grant execute on function ' || expected.signature || ' to service_role';
    if has_function_privilege('anon', v_function, 'EXECUTE')
        or has_function_privilege('authenticated', v_function, 'EXECUTE')
        or not has_function_privilege('service_role', v_function, 'EXECUTE') then
      raise exception 'Unexpected OPS DLQ panel ACL: %', expected.signature;
    end if;
  end loop;
end;
$panel_acl$;
