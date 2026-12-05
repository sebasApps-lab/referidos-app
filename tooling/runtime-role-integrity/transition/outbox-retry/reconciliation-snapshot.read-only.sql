-- Future authorized export on DEV only. Send output to an ignored private file.
-- One MVCC snapshot with exact identities/generations, no payloads or raw errors.
with origin_rows as materialized (
  select o.id, o.tenant_id, o.source_event_key, o.status, o.attempts,
         o.last_attempt_at, o.next_retry_at, o.sent_at, o.created_at,
         coalesce((to_jsonb(o)->>'dispatch_eligible')::boolean, false) as dispatch_eligible,
         encode(pg_catalog.sha256(convert_to(o.payload::text, 'UTF8')), 'hex') as payload_sha256,
         encode(pg_catalog.sha256(convert_to(jsonb_build_array(
           o.domain, o.source_table, o.source_row_id, o.source_app_id, o.event_type,
           to_char(o.occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
         )::text, 'UTF8')), 'hex') as logical_group_sha256
  from public.ops_sync_outbox o
)
select jsonb_build_object(
  'source_project_ref', 'btvrtxdizqsqrzdsgvsj',
  'source_env_key', 'dev',
  'captured_at', pg_catalog.now(),
  'read_only', pg_catalog.current_setting('transaction_read_only'),
  'rls_active', pg_catalog.row_security_active('public.ops_sync_outbox'::regclass),
  'expected_count', (select count(*) from origin_rows),
  'rows', coalesce((select jsonb_agg(o order by o.id) from origin_rows o), '[]'::jsonb)
) as snapshot;
