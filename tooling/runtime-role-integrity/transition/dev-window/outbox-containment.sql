-- Applied in the same transaction as guarded-dispatch.sql and the outbox cron pause.
alter table public.ops_sync_outbox
  add constraint ops_sync_outbox_containment_ineligible
  check (dispatch_eligible is false);

-- The legacy wrapper may still be callable by service_role or a job owner.
create or replace function public.ops_sync_trigger_cold_dispatch()
returns bigint
language sql
security definer
set search_path = ''
as $$
  select null::bigint
$$;

create function public.ops_sync_block_contained_removal()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'outbox retention is paused' using errcode = '55000';
end;
$$;

revoke all on function public.ops_sync_block_contained_removal()
  from public, anon, authenticated;

-- An old cleanup, direct delete or tenant cascade must preserve retained rows.
create trigger trg_ops_sync_outbox_containment_delete
  before delete on public.ops_sync_outbox
  for each row execute function public.ops_sync_block_contained_removal();

create trigger trg_ops_sync_outbox_containment_truncate
  before truncate on public.ops_sync_outbox
  for each statement execute function public.ops_sync_block_contained_removal();
