-- Execute on DEV btvrtxdizqsqrzdsgvsj with --read-only.
-- All counts cover the table in one snapshot. No payloads, keys or raw errors leave SQL.
with entries as (
  select domain, status, attempts, created_at, occurred_at, last_attempt_at,
         next_retry_at, source_event_key, source_table, source_row_id, source_app_id,
         event_type,
         case
           when last_error is null then 'none'
           when last_error = 'stale_sending_reset' then 'stale_sending_reset'
           when last_error = 'not_acked_by_ops_ingest' then 'not_acknowledged'
           when pg_catalog.starts_with(last_error, 'network_error:') then 'network'
           when pg_catalog.starts_with(last_error, 'mark_sent_failed:') then 'mark_sent_failed'
           else 'other'
         end as error_class
  from public.ops_sync_outbox
), totals as (
  select count(*) as rows,
         count(distinct source_event_key) as unique_keys,
         min(created_at) as oldest_enqueued,
         max(created_at) as newest_enqueued,
         min(occurred_at) as oldest_event,
         sum(attempts) as total_recorded_claims,
         count(*) filter (where attempts = 0) as never_claimed,
         count(*) filter (where attempts > 1) as claimed_more_than_once,
         count(*) filter (where attempts >= 8) as at_or_above_dead_threshold,
         count(*) filter (where status = 'sending' and
           last_attempt_at < pg_catalog.now() - interval '20 minutes') as stale_sending
  from entries
), status_counts as (
  select status, count(*) as rows,
         min(created_at) as oldest_enqueued,
         max(created_at) as newest_enqueued,
         count(*) filter (where created_at < pg_catalog.now() - interval '90 days') as over_90_days,
         count(*) filter (where created_at < pg_catalog.now() - interval '180 days') as over_180_days,
         count(*) filter (where status in ('pending', 'failed') and
           next_retry_at <= pg_catalog.now()) as ready,
         min(attempts) as min_attempts,
         pg_catalog.percentile_disc(0.5) within group (order by attempts) as median_attempts,
         pg_catalog.percentile_disc(0.95) within group (order by attempts) as p95_attempts,
         max(attempts) as max_attempts,
         min(last_attempt_at) as first_last_claim,
         max(last_attempt_at) as newest_claim
  from entries
  group by status
), domain_counts as (
  select domain, status, count(*) as rows,
         min(created_at) as oldest_enqueued,
         min(attempts) as min_attempts,
         max(attempts) as max_attempts
  from entries
  group by domain, status
), error_counts as (
  select status, error_class, count(*) as rows from entries group by status, error_class
), matching_identity_and_time as (
  select count(*) as rows, count(*) filter (where attempts > 0) as claimed_rows
  from entries
  group by domain, source_table, source_row_id, source_app_id, event_type, occurred_at
  having count(distinct source_event_key) > 1
)
select pg_catalog.now() as captured_at, current_user as read_role,
       pg_catalog.current_setting('transaction_read_only') as read_only,
       pg_catalog.row_security_active('public.ops_sync_outbox'::regclass) as rls_active_for_reader,
       (select pg_catalog.to_jsonb(t) from totals t) as totals,
       coalesce((select pg_catalog.jsonb_agg(s order by s.status) from status_counts s), '[]'::jsonb) as by_status,
       coalesce((select pg_catalog.jsonb_agg(d order by d.domain, d.status) from domain_counts d), '[]'::jsonb) as by_domain,
       coalesce((select pg_catalog.jsonb_agg(e order by e.status, e.error_class) from error_counts e), '[]'::jsonb)
         as stored_errors,
       (select count(*) from matching_identity_and_time) as origin_and_time_groups_with_multiple_keys,
       coalesce((select sum(rows) from matching_identity_and_time), 0) as rows_in_those_groups,
       coalesce((select sum(claimed_rows) from matching_identity_and_time), 0) as claimed_rows_in_those_groups,
       (select count(*) from matching_identity_and_time where claimed_rows > 1) as groups_with_multiple_claimed_rows;
