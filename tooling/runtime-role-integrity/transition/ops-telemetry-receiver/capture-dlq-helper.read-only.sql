-- Read-only helper capture. Keep the output private.
select current_setting('transaction_read_only') as read_only, current_user as reader,
       pg_get_function_identity_arguments(p.oid) as arguments,
       case when pg_get_functiondef(p.oid) !~* $check$(sb_secret_[a-z0-9_-]{16,}|sbp_[a-z0-9_-]{16,}|-----BEGIN[^\r\n]*PRIVATE KEY-----)$check$
           then pg_get_functiondef(p.oid) end as definition,
       encode(sha256(convert_to(pg_get_functiondef(p.oid),'UTF8')),'hex') as sha256
from pg_proc p join pg_namespace n on n.oid=p.pronamespace
where n.nspname='public' and p.proname='ops_telemetry_ingest_dlq_group_key';
