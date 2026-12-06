-- For a separately authorized, explicitly targeted DEV read-only preflight.
-- The previous inserts-per-day trend is a lower bound while retention is active.
with arrivals as (
  select (created_at at time zone 'UTC')::date as utc_day, count(*) as rows
  from public.ops_sync_outbox
  where created_at >= (date_trunc('day', now() at time zone 'UTC') - interval '14 days') at time zone 'UTC'
  group by 1
),
states as (
  select status, count(*) as rows, min(created_at) as oldest, max(created_at) as newest
  from public.ops_sync_outbox
  group by status
)
select current_user as reader, current_setting('transaction_read_only') as read_only,
       pg_catalog.row_security_active('public.ops_sync_outbox'::regclass) as rows_filtered_by_rls,
       pg_catalog.pg_database_size(current_database()) as database_bytes,
       pg_catalog.pg_total_relation_size('public.ops_sync_outbox'::regclass) as outbox_total_bytes,
       pg_catalog.pg_indexes_size('public.ops_sync_outbox'::regclass) as outbox_index_bytes,
       (select sum(rows) from states) as retained_rows,
       (select jsonb_agg(a order by utc_day) from arrivals a) as visible_arrivals_by_utc_day,
       (select jsonb_agg(s order by status) from states s) as visible_states,
       (select n_tup_ins from pg_catalog.pg_stat_user_tables where relid = 'public.ops_sync_outbox'::regclass)
         as insert_counter,
       (select stats_reset from pg_catalog.pg_stat_database where datname = current_database()) as stats_reset,
       now() as observed_at;
