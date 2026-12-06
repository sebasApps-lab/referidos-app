-- Phase A0. Apply only to the reviewed OPS baseline in the migrator transaction.
set local lock_timeout = '3s';
set local statement_timeout = '10s';

do $mutation_acl$
declare
  expected record;
  v_function oid;
begin
  if (select count(*) from pg_catalog.pg_proc p
      where p.pronamespace = 'public'::regnamespace
        and p.proname in ('ops_telemetry_ingest_batch',
                          'ops_telemetry_rollover_hot_to_cold',
                          'ops_telemetry_purge_expired',
                          'ops_telemetry_ingest_dlq_purge_groups_upsert_row',
                          'ops_telemetry_ingest_dlq_purge_groups_remove_row')) <> 7 then
    raise exception 'Unexpected OPS telemetry mutator signatures';
  end if;

  for expected in
    select * from (values
      ('public.ops_telemetry_ingest_batch(text,text,text,text,text,jsonb)', '339015f350acce9654cb6834226e5b27a1ff45447b670e7aa3c5cf08a9acdf60'),
      ('public.ops_telemetry_rollover_hot_to_cold(integer)', '4f5b10fb40abd5a2ca7dd1fa7e04669456b6a771fcb54117b8083e2d8c288a47'),
      ('public.ops_telemetry_purge_expired()', 'cfab713f68cf6c7e8f31674683c9989428a968dc080e3d0ab3fa33e48239622e'),
      ('public.ops_telemetry_ingest_dlq_purge_groups_upsert_row(text,text,text,text,timestamptz,timestamptz)', '388c0a1e027503908df23edaaf2bec5889b44c988afee4dba172e452d9fc91d7'),
      ('public.ops_telemetry_ingest_dlq_purge_groups_upsert_row(text,text,text,text,timestamptz,timestamptz,integer,integer)', '5be6f9874b58f57a140710e4220e4d62d30b497be592e92a3e85c1ffd492684d'),
      ('public.ops_telemetry_ingest_dlq_purge_groups_remove_row(text,text,text,text,timestamptz)', '9c0f835b9a6ea175c0fc2889f9fc0eae8fdecfe9433fcdd0fa65285c7bb5018e'),
      ('public.ops_telemetry_ingest_dlq_purge_groups_remove_row(text,text,text,text,timestamptz,integer,integer)', 'b951fcd52c33d1e93cd7f17aa668e0fad60c1652956b43f9d8e2677fc70b375a')
    ) as known(signature, sha256)
  loop
    v_function := pg_catalog.to_regprocedure(expected.signature);
    if pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.pg_get_functiondef(v_function), 'UTF8')), 'hex')
         is distinct from expected.sha256
       or not exists (select 1 from pg_catalog.pg_proc p where p.oid = v_function and p.prosecdef
                        and p.proowner = 'postgres'::regrole)
       or not pg_catalog.has_function_privilege('service_role', v_function, 'EXECUTE') then
      raise exception 'OPS telemetry mutator baseline changed: %', expected.signature;
    end if;

    execute 'revoke execute on function ' || expected.signature || ' from public, anon, authenticated';
    execute 'grant execute on function ' || expected.signature || ' to service_role';

    if pg_catalog.has_function_privilege('anon', v_function, 'EXECUTE')
       or pg_catalog.has_function_privilege('authenticated', v_function, 'EXECUTE')
       or not pg_catalog.has_function_privilege('service_role', v_function, 'EXECUTE')
       or not pg_catalog.has_function_privilege('postgres', v_function, 'EXECUTE')
       or exists (
         select 1 from pg_catalog.pg_proc p
         cross join lateral pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
         where p.oid = v_function and a.grantee = 0 and a.privilege_type = 'EXECUTE'
       ) then
      raise exception 'Unexpected OPS telemetry mutator ACL: %', expected.signature;
    end if;
  end loop;
end;
$mutation_acl$;
