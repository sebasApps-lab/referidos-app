-- Count error signatures without projecting messages or row identifiers.
select
  count() as recorded_mark_failed_errors,
  countIf(positionCaseInsensitive(event_message, 'null value in column') > 0
    and positionCaseInsensitive(event_message, 'next_retry_at') > 0) as next_retry_at_not_null_errors,
  max(timestamp) as latest_utc
from logs
where source = 'function_logs'
  and positionCaseInsensitive(event_message, 'ops_sync_mark_failed_error') > 0
