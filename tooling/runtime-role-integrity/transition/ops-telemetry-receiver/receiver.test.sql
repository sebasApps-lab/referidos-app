-- Run only in the isolated OPS fixture created by test-local.mjs.
begin;

create schema testkit;
create function testkit.ok(condition boolean, label text) returns void language plpgsql as $$
begin
  if condition is distinct from true then raise exception 'Test failed: %', label; end if;
end
$$;

create function testkit.event(event_key text, tenant uuid default '11111111-1111-4111-8111-111111111111')
returns jsonb language sql as $$
  select jsonb_build_object(
    'source_event_key', event_key, 'tenant_id', tenant, 'domain', 'support',
    'source_table', 'fixture', 'source_row_id', event_key, 'source_app_id', 'fixture',
    'event_type', 'fixture', 'retention_tier', 'short',
    'occurred_at', now() - interval '1 day',
    'payload', jsonb_build_object('fixture_key', true)
  )
$$;

grant usage on schema testkit to service_role, anon, authenticated;

set local role service_role;

create temp table mixed as
select r.* from public.ops_telemetry_ingest_batch('dev-fixture','dev','fixture',null,'cold',jsonb_build_array(
  testkit.event('a-invalid-first') || '{"tenant_id":"invalid","payload":{"first_only":true}}',
  testkit.event('b-valid'),
  testkit.event('c-invalid-last') || '{"tenant_id":"invalid","payload":{"last_only":true,"extra":1}}'
)) r;
select testkit.ok((select array_agg(status order by source_event_key) from mixed) =
  array['rejected','accepted','rejected'], 'invalid first and last do not abort the valid receipt');
select testkit.ok((select count(*) from public.ops_telemetry_ingest_dlq
  where tenant_id is null and reason='invalid_tenant_id' and occurred_at = now() and raw_event_size_bytes > 0
    and ((source_event_key='a-invalid-first' and payload_keys=array['first_only'] and payload_key_count=1)
      or (source_event_key='c-invalid-last' and payload_keys=array['extra','last_only'] and payload_key_count=2))) = 2,
  'DLQ receives current metadata and initializes required date even before validation');
select testkit.ok((select count(*) from public.ops_telemetry_ingested_keys where source_event_key in
  ('a-invalid-first','c-invalid-last')) = 0, 'invalid events do not claim a ledger key');
select testkit.ok(not exists(select 1 from information_schema.columns
  where table_schema='public' and table_name='ops_telemetry_ingest_dlq' and column_name in ('raw_event','payload')),
  'DLQ schema remains metadata only');

select testkit.ok((select status from public.ops_telemetry_ingest_batch(
  'dev-fixture','dev','fixture',null,'cold',jsonb_build_array(testkit.event('b-valid'))))='duplicate',
  'matching replay deduplicates');
update public.ops_telemetry_ingested_keys set last_seen_at=now()-interval '2 days' where source_event_key='b-valid';
create temp table original_key as select * from public.ops_telemetry_ingested_keys where source_event_key='b-valid';
select testkit.ok((select status from public.ops_telemetry_ingest_batch(
  'staging-fixture','staging','fixture',null,'cold',jsonb_build_array(testkit.event('b-valid'))))='rejected',
  'cross-project collision rejected');
select testkit.ok((select status from public.ops_telemetry_ingest_batch(
  'dev-fixture','staging','fixture',null,'cold',jsonb_build_array(testkit.event('b-valid'))))='rejected',
  'cross-environment collision rejected even with matching project');
select testkit.ok((select status from public.ops_telemetry_ingest_batch(
  'dev-fixture','dev','fixture',null,'cold',jsonb_build_array(testkit.event(
    'b-valid','22222222-2222-4222-8222-222222222222'))))='rejected',
  'cross-tenant collision rejected');
select testkit.ok((select status from public.ops_telemetry_ingest_batch(
  'dev-fixture','dev','fixture',null,'cold',jsonb_build_array(
    testkit.event('b-valid') || '{"payload":{"changed":true}}')))='rejected',
  'same scope with changed payload is a collision');
select testkit.ok((select to_jsonb(k) from public.ops_telemetry_ingested_keys k where k.source_event_key='b-valid') =
  (select to_jsonb(k) from original_key k),
  'conflicts preserve original ledger identity and expiry');
select testkit.ok((select array_agg(status order by status) from public.ops_telemetry_ingest_batch(
  'dev-fixture','dev','fixture',null,'cold',jsonb_build_array(testkit.event('same-batch'),testkit.event('same-batch')))) =
  array['accepted','duplicate'], 'two identical entries have an acceptance and a duplicate');
select testkit.ok((select count(*) from public.ops_telemetry_events_hot where source_event_key='same-batch') = 1,
  'two identical entries materialize only one event');

update public.ops_telemetry_ingested_keys set event_sha256=null where source_event_key='b-valid';
select testkit.ok((select status from public.ops_telemetry_ingest_batch(
  'dev-fixture','dev','fixture',null,'cold',jsonb_build_array(testkit.event('b-valid'))))='duplicate',
  'legacy event proves the duplicate when hot payload is retained');
delete from public.ops_telemetry_events_hot where source_event_key='b-valid';
select testkit.ok((select status from public.ops_telemetry_ingest_batch(
  'dev-fixture','dev','fixture',null,'cold',jsonb_build_array(testkit.event('b-valid'))))='unresolved',
  'legacy key alone cannot acknowledge delivery');
select testkit.ok((select count(*) from public.ops_telemetry_events_hot where source_event_key='b-valid') = 0,
  'unresolved does not reinsert');

select testkit.ok((select status from public.ops_telemetry_ingest_batch(
  'dev-fixture','dev','fixture',null,'cold',jsonb_build_array(
    testkit.event('hashed-retained-key') || '{"occurred_at":null}')))='accepted',
  'missing occurrence retains existing fallback for newly accepted events');
delete from public.ops_telemetry_events_hot where source_event_key='hashed-retained-key';
select testkit.ok((select status from public.ops_telemetry_ingest_batch(
  'dev-fixture','dev','fixture',null,'cold',jsonb_build_array(
    testkit.event('hashed-retained-key') || '{"occurred_at":null}')))='duplicate',
  'new hashed identity remains provable after payload expires');

reset role;

alter table public.ops_telemetry_events_hot add constraint fixture_test_insert_failure
  check (source_app_id <> 'fixture-disallowed');
set local role service_role;
select testkit.ok((select status from public.ops_telemetry_ingest_batch(
  'dev-fixture','dev','fixture',null,'cold',jsonb_build_array(
    testkit.event('insert-will-fail') || '{"source_app_id":"fixture-disallowed"}'))) = 'rejected',
  'failed hot insert is an item rejection');
select testkit.ok(not exists(select 1 from public.ops_telemetry_ingested_keys where source_event_key='insert-will-fail'),
  'failed hot insert rolls back new ledger key');

reset role;
create function testkit.transient_failure() returns trigger language plpgsql as $$
begin
  if new.source_event_key='operational-failure' then
    raise exception 'fixture transactional failure' using errcode='40001';
  end if;
  return new;
end
$$;
create trigger fixture_transient_failure before insert on public.ops_telemetry_events_hot
for each row execute function testkit.transient_failure();
set local role service_role;
do $$ begin
  begin
    perform public.ops_telemetry_ingest_batch('dev-fixture','dev','fixture',null,'cold',
      jsonb_build_array(testkit.event('operational-failure')));
    raise exception 'operational failure returned an acknowledgement';
  exception when serialization_failure then null; end;
end $$;
select testkit.ok(not exists(select 1 from public.ops_telemetry_ingested_keys where source_event_key='operational-failure')
  and not exists(select 1 from public.ops_telemetry_ingest_dlq where source_event_key='operational-failure'),
  'operational failure leaves neither a claimed key nor a row-level rejection');

-- The panel uses service_role with the three existing RPC signatures.
select testkit.ok(public.ops_telemetry_next_purge_at() is not null, 'DLQ time helper');
select count(*) from public.ops_telemetry_ingest_dlq_summary_for_next_purge();
select count(*) from public.ops_telemetry_ingest_dlq_groups_for_next_purge(2);
select count(*) from public.ops_telemetry_ingest_dlq_events_for_next_purge('fixture', 2, 0);
reset role;

-- The two real cron definitions are owned by postgres. Test their exact RPCs,
-- with no scheduling or other processes involved in this disposable database.
select status from public.ops_telemetry_ingest_batch(
  'dev-fixture','dev','fixture',null,'cold',jsonb_build_array(
    testkit.event('to-cold') || jsonb_build_object('occurred_at',now()-interval '8 days')));
select public.ops_telemetry_rollover_hot_to_cold(20000);
select testkit.ok(exists(select 1 from public.ops_telemetry_events_cold where source_event_key='to-cold'),
  'rollover moves a due hot event to cold');
select testkit.ok((select status from public.ops_telemetry_ingest_batch(
  'dev-fixture','dev','fixture',null,'cold',jsonb_build_array(
    testkit.event('to-cold') || jsonb_build_object('occurred_at',now()-interval '8 days'))))='duplicate',
  'replay remains valid after rollover');
insert into public.ops_telemetry_ingested_keys
  (source_event_key,tenant_id,source_project_ref,source_env_key,domain,retention_tier,first_seen_at,last_seen_at)
values ('expired-fixture','11111111-1111-4111-8111-111111111111','dev-fixture','dev','support','short',
  now()-interval '181 days', now()-interval '181 days');
update public.ops_telemetry_ingest_dlq set expires_at=now()-interval '1 day' where source_event_key='a-invalid-first';
select public.ops_telemetry_purge_expired();
select testkit.ok(not exists(select 1 from public.ops_telemetry_ingested_keys where source_event_key='expired-fixture')
  and not exists(select 1 from public.ops_telemetry_ingest_dlq where source_event_key='a-invalid-first')
  and exists(select 1 from public.ops_telemetry_ingested_keys where source_event_key='to-cold'),
  'purge removes expired evidence and preserves a referenced key');

set local role anon;
do $$ begin
  begin perform public.ops_telemetry_ingest_batch('dev-fixture','dev',null,null,null,'[]');
    raise exception 'anon ingest executed';
  exception when insufficient_privilege then null; end;
  begin perform public.ops_telemetry_purge_expired(); raise exception 'anon purge executed';
  exception when insufficient_privilege then null; end;
end $$;
reset role;
set local role authenticated;
do $$ begin
  begin perform public.ops_telemetry_rollover_hot_to_cold(1); raise exception 'client rollover executed';
  exception when insufficient_privilege then null; end;
end $$;
reset role;

select 'PASS telemetry SQL behavior, ACL, DLQ and expiration';
rollback;
