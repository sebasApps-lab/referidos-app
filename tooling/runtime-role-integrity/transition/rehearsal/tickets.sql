-- Public relations needed by the isolated HTTP scenarios. Auth is provided by GoTrue.
create table public.support_threads (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid references public.tenants(id),
  public_id text not null unique default ('LAB-' || gen_random_uuid()::text),
  user_id uuid not null references public.usuarios(id),
  user_public_id text not null,
  created_by_user_id uuid references public.usuarios(id),
  category text not null,
  severity text not null,
  status text not null,
  summary text,
  context jsonb,
  client_request_id text,
  suggested_contact_name text,
  suggested_tags text[],
  app_channel text,
  origin_source text,
  wa_link text,
  wa_message_text text,
  created_at timestamptz not null default now()
);
create table public.support_thread_events (
  thread_id uuid not null references public.support_threads(id),
  event_type text not null,
  actor_role text,
  actor_id uuid,
  details jsonb
);
create table public.support_runtime_flags (
  tenant_id uuid primary key references public.tenants(id),
  auto_assignment_enabled boolean not null
);
create table public.support_macros_cache (
  id uuid primary key default gen_random_uuid(),
  category_id uuid,
  category_code text,
  audience_roles text[],
  app_targets text[],
  status text
);
create table public.support_macro_categories_cache (
  id uuid primary key default gen_random_uuid(),
  code text,
  label text,
  description text,
  app_targets text[],
  sort_order integer,
  status text
);
alter table public.support_threads enable row level security;
alter table public.support_thread_events enable row level security;
alter table public.support_runtime_flags enable row level security;
alter table public.support_macros_cache enable row level security;
alter table public.support_macro_categories_cache enable row level security;
grant select, insert, update on public.support_threads to service_role;
grant select, insert on public.support_thread_events to service_role;
grant select on public.support_runtime_flags, public.support_macros_cache,
  public.support_macro_categories_cache to service_role;
insert into public.support_runtime_flags (tenant_id, auto_assignment_enabled)
select id, false from public.tenants;
