-- The containment, then the exact authority migration and integral cron modes, ran first.
select testkit.assert_true(
  (select array_agg(jobid order by jobid) from cron.job where active) = array[1,3,4,7]::bigint[],
  'only non-outbox jobs were restored'
);

do $assertions$
declare
  routine record;
  scoped_count integer := 0;
begin
  for routine in
    select p.oid,p.proowner,p.proacl
    from pg_catalog.pg_proc p
    where p.pronamespace = 'public'::regnamespace and p.proname in (
      'ops_sync_claim_outbox','ops_sync_cleanup','ops_sync_trigger_cold_dispatch',
      'ops_sync_enqueue','ops_sync_upsert_runtime_config'
    )
  loop
    scoped_count := scoped_count + 1;
    if has_function_privilege('anon',routine.oid,'EXECUTE')
       or has_function_privilege('authenticated',routine.oid,'EXECUTE')
       or not has_function_privilege('service_role',routine.oid,'EXECUTE')
       or exists (
         select 1 from aclexplode(coalesce(routine.proacl,acldefault('f',routine.proowner))) acl
         where acl.grantee = 0 and acl.privilege_type = 'EXECUTE'
       ) then
      raise exception 'authority transition lost the closed outbox ACL';
    end if;
  end loop;
  perform testkit.assert_true(scoped_count = 6, 'expected six outbox signatures');
  perform testkit.assert_true(
    not has_any_column_privilege('authenticated','public.ops_sync_runtime_config','SELECT, UPDATE')
    and not has_any_column_privilege('authenticated','public.ops_sync_outbox','INSERT, UPDATE')
    and not has_table_privilege('authenticated','public.ops_sync_outbox','DELETE, TRUNCATE'),
    'outbox configuration and direct writes remain closed');
end;
$assertions$;

insert into public.tenants(id,name)
values ('10000000-0000-4000-8000-000000000003','Held outbox fixture tenant');

set role service_role;
do $service$
begin
  begin
    perform public.ops_sync_claim_outbox(1);
    raise exception 'the previous claim opened';
  exception when sqlstate '55000' then null;
  end;
  for counter in 1..2 loop
    perform public.ops_sync_enqueue(
      '10000000-0000-4000-8000-000000000003','support','fixture','new',
      'held-new','fixture','fixture',now(),'short','{}'::jsonb
    );
  end loop;
  if exists (select 1 from public.ops_sync_claim_outbox(100,1))
     or public.ops_sync_trigger_cold_dispatch() is not null then
    raise exception 'service role could claim or queue a delivery';
  end if;
  perform public.ops_sync_cleanup(1,1,1,1,1,1);
  begin
    update public.ops_sync_outbox set dispatch_eligible = true where source_event_key = 'held-new';
    raise exception 'machine enabled a held row';
  exception when check_violation then null;
  end;
  begin
    delete from public.ops_sync_outbox where source_event_key = 'held-sent';
    raise exception 'direct service delete bypassed retention';
  exception when sqlstate '55000' then null;
  end;
end;
$service$;
reset role;

do $owner$
begin
  begin
    delete from public.tenants where id = '10000000-0000-4000-8000-000000000003';
    raise exception 'tenant cascade removed a held event';
  exception when sqlstate '55000' then null;
  end;
  begin
    truncate public.ops_sync_outbox;
    raise exception 'truncate removed held evidence';
  exception when sqlstate '55000' then null;
  end;
  perform testkit.assert_true(
    (select count(*) from public.ops_sync_outbox) = 6
    and (select count(*) from public.ops_sync_outbox where source_event_key = 'held-new') = 1
    and not exists (select 1 from public.ops_sync_outbox where dispatch_eligible)
    and not exists (
      select 1 from testkit.outbox_before_hold b
      left join public.ops_sync_outbox o using(id)
      where (to_jsonb(o) - 'dispatch_eligible') is distinct from b.row_bytes
    ), 'five historical events and one idempotent enqueue survived with unchanged eligibility');
end;
$owner$;

select 'PASS containment and authority together, preserved enqueue, zero claims and deletions, scoped cron restoration' as result;
