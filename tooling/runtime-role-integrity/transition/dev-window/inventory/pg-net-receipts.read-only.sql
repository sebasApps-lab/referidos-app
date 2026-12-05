-- Fill only with pg_net request IDs captured from DEV during the approved window.
select id, created, status_code, timed_out, error_msg is not null as has_transport_error
from net._http_response
where id = any (array[]::bigint[])
order by id;
