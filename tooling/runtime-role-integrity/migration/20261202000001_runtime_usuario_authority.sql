-- Runtime de Referidos App. Aplicar como operador de base de datos, fuera de OPS.
begin;

set local lock_timeout = '5s';

-- Auth sigue sincronizando datos de identidad, nunca roles de metadatos.
create or replace function public.sync_auth_user_profile()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.usuarios
  set email = new.email,
      telefono = coalesce(new.raw_user_meta_data->>'telefono', new.phone, telefono),
      nombre = coalesce(new.raw_user_meta_data->>'nombre', nombre)
  where id_auth = new.id;
  return new;
end;
$$;

alter table public.usuarios
  add column if not exists password_rotation_version uuid not null
    default '00000000-0000-0000-0000-000000000000'::uuid;

-- Reemitir la obligación invalida cualquier confirmación que esté en vuelo.
create or replace function public.runtime_rearm_password_rotation()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if current_user in ('postgres', 'supabase_admin', 'service_role')
     and current_setting('role', true) in ('none', current_user::text) then
    new.password_rotation_version := gen_random_uuid();
  end if;
  return new;
end;
$$;

revoke all on function public.runtime_rearm_password_rotation()
  from public, anon, authenticated, service_role;

drop trigger if exists trg_runtime_rearm_password_rotation on public.usuarios;
create trigger trg_runtime_rearm_password_rotation
before update of must_change_password on public.usuarios
for each row when (new.must_change_password is true)
execute function public.runtime_rearm_password_rotation();

-- Sólo el backend confirma, tras Auth, la versión que observó antes del cambio.
create or replace function public.runtime_confirm_password_rotation(
  p_auth_user_id uuid, p_password_rotation_version uuid
)
returns boolean
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if current_user <> 'service_role'
     or current_setting('role', true) not in ('none', 'service_role') then
    raise exception 'runtime_password_confirmation_requires_service_role' using errcode = '42501';
  end if;
  update public.usuarios
  set must_change_password = false, has_password = true
  where id_auth = p_auth_user_id
    and password_rotation_version = p_password_rotation_version;
  return found;
end;
$$;

revoke all on function public.runtime_confirm_password_rotation(uuid, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.runtime_confirm_password_rotation(uuid, uuid) to service_role;

create or replace function public.runtime_current_profile_auth_facts()
returns table (email text, email_verified boolean)
language sql
stable
security definer
set search_path = ''
as $$
  select u.email::text, u.email_confirmed_at is not null
  from auth.users u
  where u.id = (select auth.uid());
$$;

revoke all on function public.runtime_current_profile_auth_facts()
  from public, anon, authenticated, service_role;
grant execute on function public.runtime_current_profile_auth_facts() to authenticated;

create or replace function public.runtime_guard_usuario_authority()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
declare
  request_role text := current_setting('role', true);
  auth_email text;
  auth_email_verified boolean;
begin
  -- Las operaciones administrativas legítimas usan una identidad SQL confiable.
  -- El rol SQL de la conexión sigue visible dentro de funciones SECURITY DEFINER.
  if current_user in ('postgres', 'supabase_admin', 'supabase_auth_admin')
     and request_role in ('none', 'postgres', 'supabase_admin', 'supabase_auth_admin') then
    return new;
  end if;

  if current_user = 'service_role' and request_role in ('none', 'service_role') then
    -- validate-registration actúa por solicitud del titular con credenciales
    -- servidor. No puede reabrir cuentas bloqueadas, suspendidas o eliminadas.
    if tg_op = 'UPDATE' and old.role in ('cliente', 'negocio')
       and new.account_status = 'active' and old.account_status is distinct from 'active'
       and old.account_status is distinct from 'pending' then
      raise exception 'runtime_profile_activation_requires_pending' using errcode = '42501';
    end if;
    -- El aprovisionamiento de personal permanece como operación servidor.
    return new;
  end if;

  if current_user <> 'authenticated' then
    raise exception 'runtime_profile_writer_not_authorized' using errcode = '42501';
  end if;

  if tg_op = 'INSERT' then
    if new.id_auth is null or new.id_auth is distinct from auth.uid() then
      raise exception 'runtime_profile_identity_mismatch' using errcode = '42501';
    end if;
    if ((new.role = 'cliente' and new.account_status = 'active')
        or (new.role = 'negocio' and new.account_status = 'pending')) is not true then
      raise exception 'runtime_profile_initial_role_or_status_not_allowed' using errcode = '42501';
    end if;

    -- PWA y Android envían el email de Auth. La marca de confirmación se deriva en SQL.
    select facts.email, facts.email_verified
      into auth_email, auth_email_verified
    from public.runtime_current_profile_auth_facts() facts;
    if nullif(btrim(auth_email), '') is null
       or lower(btrim(new.email)) is distinct from lower(btrim(auth_email)) then
      raise exception 'runtime_profile_email_mismatch' using errcode = '42501';
    end if;
    new.email := auth_email;
    new.email_verificado := auth_email_verified;
    return new;
  end if;

  if row(new.id, new.id_auth, new.tenant_id, new.public_id, new.email, new.email_verificado)
     is distinct from
     row(old.id, old.id_auth, old.tenant_id, old.public_id, old.email, old.email_verificado) then
    raise exception 'runtime_profile_identity_is_server_managed' using errcode = '42501';
  end if;

  if row(new.must_change_password, new.password_rotation_version)
     is distinct from row(old.must_change_password, old.password_rotation_version) then
    raise exception 'runtime_profile_password_rotation_is_server_managed' using errcode = '42501';
  end if;

  if row(new.role, new.account_status) is distinct from row(old.role, old.account_status) then
    -- Compatibilidad con la rama defensiva de Android para perfiles heredados sin rol.
    if ((old.role is null or old.role = '') and old.id_auth = auth.uid()
       and old.account_status = 'pending'
       and ((new.role = 'cliente' and new.account_status = 'active')
            or (new.role = 'negocio' and new.account_status = 'pending'))) is not true then
      raise exception 'runtime_profile_authority_is_server_managed' using errcode = '42501';
    end if;
  end if;
  return new;
end;
$$;

revoke all on function public.runtime_guard_usuario_authority()
  from public, anon, authenticated, service_role;

drop trigger if exists trg_runtime_guard_usuario_authority on public.usuarios;
create trigger trg_runtime_guard_usuario_authority
before insert or update on public.usuarios
for each row execute function public.runtime_guard_usuario_authority();

-- El cliente mantiene la forma del INSERT antiguo. ID, ID público y tenant
-- los generan el default y los triggers ya instalados.
revoke insert, delete, truncate, trigger on table public.usuarios from public, anon, authenticated;
grant insert (id_auth, email, nombre, apellido, telefono, role, account_status)
  on public.usuarios to authenticated;

-- DEV registró otro contenido bajo 20260208. Aplicar la protección a los tres.
drop policy if exists user_session_devices_update_label_own on public.user_session_devices;
revoke insert, update, delete, truncate, trigger on table public.user_session_devices
  from public, anon, authenticated;

-- session-register sólo puede reconocer una sesión revocada si se conserva
-- el registro de revocación. La poda ordinaria no lo elimina.
create or replace function public.prune_user_session_devices(p_user_id uuid default null)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  deleted_count bigint;
begin
  delete from public.user_session_devices
  where revoked_at is null
    and (p_user_id is null or user_id = p_user_id)
    and coalesce(last_seen_at, created_at) < now() - interval '60 days';
  get diagnostics deleted_count = row_count;
  return deleted_count;
end;
$$;

revoke execute on function public.prune_user_session_devices(uuid)
  from public, anon, authenticated;
grant execute on function public.prune_user_session_devices(uuid) to service_role;

-- Las consultas REST directas conservan RLS para clientes. El personal
-- requiere además cuenta activa, sesión propia vigente y rotación satisfecha.
create or replace function public.runtime_staff_surface_allowed()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select not exists (
    select 1 from public.usuarios u
    where u.id_auth = (select auth.uid())
      and lower(btrim(u.role)) in ('admin', 'soporte', 'support', 'dev', 'empleado')
      and (u.account_status is distinct from 'active'
           or u.must_change_password is distinct from false
           or not coalesce(public.is_current_session_valid(), false))
  );
$$;
revoke all on function public.runtime_staff_surface_allowed()
  from public, anon, authenticated, service_role;
grant execute on function public.runtime_staff_surface_allowed() to authenticated;

create or replace function public.is_admin()
returns boolean
language sql
security definer
set search_path = ''
as $$
  select public.runtime_staff_surface_allowed() and exists (
    select 1 from public.usuarios u where u.id_auth = (select auth.uid()) and u.role = 'admin'
  );
$$;

create or replace function public.is_support()
returns boolean
language sql
security definer
set search_path = ''
as $$
  select public.runtime_staff_surface_allowed() and exists (
    select 1 from public.usuarios u where u.id_auth = (select auth.uid()) and u.role = 'soporte'
  );
$$;

do $$
declare
  target text;
  routine regprocedure;
begin
  foreach target in array array[
    'support_threads', 'support_thread_events', 'support_thread_notes',
    'support_agent_profiles', 'support_agent_events', 'support_agent_sessions',
    'support_user_logs', 'support_macros', 'support_macros_cache',
    'support_macro_categories_cache', 'support_macro_sync_state', 'support_macro_usage_events',
    'support_apps', 'support_app_sync_state', 'support_runtime_flags',
    'anon_support_profiles', 'obs_issues', 'obs_events', 'obs_event_attachments',
    'obs_policy_rules', 'obs_releases', 'obs_error_catalog',
    'obs_release_snapshots', 'obs_release_snapshot_components',
    'ops_sync_outbox'
  ] loop
    if to_regclass('public.' || target) is null then continue; end if;
    if not (select c.relrowsecurity from pg_catalog.pg_class c
            where c.oid = to_regclass('public.' || target)) then
      raise exception 'runtime_staff_surface_requires_rls: %', target;
    end if;
    execute format('drop policy if exists runtime_staff_surface_guard on public.%I', target);
    execute format(
      'create policy runtime_staff_surface_guard on public.%I as restrictive for all to authenticated
       using ((select public.runtime_staff_surface_allowed()))
       with check ((select public.runtime_staff_surface_allowed()))', target
    );
  end loop;

  -- Configuración de credenciales consumida por despachadores servidor.
  if to_regclass('public.ops_sync_runtime_config') is not null then
    revoke all on public.ops_sync_runtime_config from public, anon, authenticated;
    if exists (
      select 1 from unnest(array['anon', 'authenticated']) as client(role_name)
      where pg_catalog.has_any_column_privilege(role_name, 'public.ops_sync_runtime_config', 'SELECT')
         or pg_catalog.has_any_column_privilege(role_name, 'public.ops_sync_runtime_config', 'UPDATE')
         or pg_catalog.has_any_column_privilege(role_name, 'public.ops_sync_runtime_config', 'INSERT')
         or pg_catalog.has_table_privilege(role_name, 'public.ops_sync_runtime_config', 'DELETE, TRUNCATE, TRIGGER')
    ) then
      raise exception 'runtime_ops_dispatch_config_client_acl';
    end if;
  end if;

  -- Estas RPC son de máquina u operador. Los definers pueden escribir
  -- sin pasar por las políticas aplicadas al usuario por PostgREST.
  for routine in
    select p.oid::regprocedure from pg_catalog.pg_proc p
    join pg_catalog.pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prokind = 'f' and p.proname in (
      'ops_sync_upsert_runtime_config', 'ops_sync_claim_outbox', 'ops_sync_cleanup', 'ops_sync_enqueue',
      'ops_sync_trigger_cold_dispatch', 'support_macros_trigger_cold_dispatch',
      'support_cleanup', 'obs_upsert_issue', 'obs_upsert_error_catalog'
    )
  loop
    execute format('revoke execute on function %s from public, anon, authenticated', routine);
    execute format('grant execute on function %s to service_role', routine);
    if pg_catalog.has_function_privilege('anon', routine::oid, 'EXECUTE')
       or pg_catalog.has_function_privilege('authenticated', routine::oid, 'EXECUTE') then
      raise exception 'runtime_machine_rpc_client_acl: %', routine;
    end if;
  end loop;
end;
$$;

-- Los clientes de máquina conservan sus permisos. El rol autenticado ya
-- pasa por versioning_is_admin(); el rol anónimo no debe entrar al definer.
do $$
declare
  routine regprocedure;
begin
  foreach routine in array array[
    'public.versioning_promote_release(text,text,text,text,text,text)'::regprocedure,
    'public.versioning_request_deploy(text,text,text,text,text,jsonb)'::regprocedure,
    'public.versioning_approve_deploy_request(uuid,text,boolean,text)'::regprocedure,
    'public.versioning_reject_deploy_request(uuid,text,text)'::regprocedure,
    'public.versioning_execute_deploy_request(uuid,text,text,text,text,jsonb)'::regprocedure,
    'public.versioning_finalize_deploy_request(uuid,text,text,text,text,jsonb)'::regprocedure
  ] loop
    execute format('revoke execute on function %s from public, anon', routine);
    if pg_catalog.has_function_privilege('anon', routine::oid, 'EXECUTE')
       or not pg_catalog.has_function_privilege('authenticated', routine::oid, 'EXECUTE')
       or not pg_catalog.has_function_privilege('service_role', routine::oid, 'EXECUTE') then
      raise exception 'runtime_versioning_rpc_unexpected_acl: %', routine;
    end if;
  end loop;
end;
$$;

-- La lectura pública de categorías resuelve alias en el registro local.
-- Las entradas expiradas se excluyen sin invocar la poda ni la sincronización.
create or replace function public.support_resolve_cached_app_channel(p_value text)
returns text
language sql
stable
security invoker
set search_path = ''
as $$
  with request as (
    select public.support_normalize_app_key(
             case when lower(btrim(p_value)) in ('support', 'soporte', 'admin_support', 'support_admin')
                  then 'referidos_app' else p_value end,
             'prelaunch_web'
           ) as app,
           public.resolve_default_tenant_id() as tenant
  ), visible as (
    select s.app_key, s.is_active, s.updated_at,
           (s.app_key = r.app or lower(s.app_code) = r.app or r.app = any(s.aliases)) as exact_match
    from public.support_apps s
    join request r on s.tenant_id = r.tenant
    where (s.is_active or s.purge_after is null or s.purge_after > now())
      and (s.app_key = 'prelaunch_web' or s.app_key = r.app
           or lower(s.app_code) = r.app or r.app = any(s.aliases))
  )
  select coalesce(
    (select app_key from visible
     order by exact_match desc nulls last, is_active desc, updated_at desc, app_key limit 1),
    'prelaunch_web'
  );
$$;
revoke execute on function public.support_resolve_cached_app_channel(text) from public, anon, authenticated;
grant execute on function public.support_resolve_cached_app_channel(text) to service_role;

-- Conservar el contrato del registro también para sus consumidores anteriores.
-- Filtrar caducados es parte de la lectura. La eliminación pertenece al
-- proceso autorizado de sincronización y a la rutina explícita de retención.
create or replace function public.support_resolve_app_identity(
  p_value text,
  p_fallback text default 'referidos_app'
)
returns table(
  app_key text,
  app_code text,
  display_name text,
  origin_source_default text,
  is_active boolean,
  purge_after timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_tenant_id uuid := coalesce(public.current_usuario_tenant_id(), public.resolve_default_tenant_id());
  v_fallback text := public.support_normalize_app_key(p_fallback, 'referidos_app');
  v_value text := public.support_normalize_app_key(p_value, v_fallback);
  v_row public.support_apps%rowtype;
begin
  if v_tenant_id is null then
    raise exception 'support_resolve_app_identity: tenant_id unresolved';
  end if;

  select s.* into v_row
  from public.support_apps s
  where s.tenant_id = v_tenant_id
    and (s.is_active or s.purge_after is null or s.purge_after > now())
    and (s.app_key = v_fallback or s.app_key = v_value
         or lower(s.app_code) = v_value or v_value = any(s.aliases))
  order by case when s.app_key = v_value or lower(s.app_code) = v_value
                     or v_value = any(s.aliases) then 0 else 1 end,
           s.is_active desc, s.updated_at desc, s.app_key
  limit 1;

  if v_row.app_key is not null then
    return query select v_row.app_key, v_row.app_code, v_row.display_name,
      case when lower(btrim(v_row.origin_source_default)) = 'admin_support'
           then 'admin_support' else 'user' end,
      v_row.is_active, v_row.purge_after;
    return;
  end if;

  return query select v_fallback,
    case v_fallback when 'referidos_app' then 'referidos-pwa'
         when 'prelaunch_web' then 'prelaunch' when 'android_app' then 'android-app'
         else v_fallback end,
    case v_fallback when 'referidos_app' then 'PWA'
         when 'prelaunch_web' then 'waitlist' when 'android_app' then 'Android'
         else initcap(replace(v_fallback, '_', ' ')) end,
    'user'::text, true, null::timestamptz;
end;
$$;

-- El contrato de dos argumentos se instala en esta misma transacción. Así
-- los handlers nuevos pueden degradar a alias locales si aún falta el SQL.
create or replace function public.support_resolve_cached_app_channel(p_value text, p_fallback text)
returns text
language sql
stable
security invoker
set search_path = ''
as $$
  select a.app_key from public.support_resolve_app_identity(p_value, p_fallback) a;
$$;
revoke execute on function public.support_resolve_cached_app_channel(text,text) from public, anon, authenticated;
grant execute on function public.support_resolve_cached_app_channel(text,text) to service_role;

create or replace function public.support_apps_prune_expired(p_tenant_id uuid default null)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  caller_role text := current_setting('role', true);
  tenant uuid;
  deleted_count integer;
begin
  -- Los resolvers invocan esta función en contextos anónimos y autenticados.
  -- La identidad del dueño del definer no da permiso para podar.
  if caller_role = 'authenticated' then
    if not public.is_admin() then return 0; end if;
    tenant := public.current_usuario_tenant_id();
    if p_tenant_id is not null and p_tenant_id is distinct from tenant then return 0; end if;
  elsif caller_role = 'service_role'
      or (caller_role = 'none' and session_user in ('postgres', 'supabase_admin', 'service_role')) then
    tenant := coalesce(p_tenant_id, public.resolve_default_tenant_id());
  else
    return 0;
  end if;
  if tenant is null then return 0; end if;
  delete from public.support_apps
  where tenant_id = tenant and is_active = false and purge_after <= now();
  get diagnostics deleted_count = row_count;
  return deleted_count;
end;
$$;
revoke execute on function public.support_apps_prune_expired(uuid) from public, anon, authenticated;
grant execute on function public.support_apps_prune_expired(uuid) to service_role;

do $$
begin
  if exists (
    select 1
    from pg_catalog.pg_attribute a
    where a.attrelid = 'public.usuarios'::regclass and a.attnum > 0 and not a.attisdropped
      and (
        pg_catalog.has_column_privilege('anon', a.attrelid, a.attnum, 'INSERT')
        or pg_catalog.has_column_privilege('authenticated', a.attrelid, a.attnum, 'INSERT')
            is distinct from (a.attname in ('id_auth', 'email', 'nombre', 'apellido', 'telefono', 'role', 'account_status'))
      )
  ) or exists (
    select 1
    from unnest(array['anon', 'authenticated']) as client(role_name)
    where pg_catalog.has_table_privilege(role_name, 'public.usuarios', 'DELETE, TRUNCATE, TRIGGER')
       or pg_catalog.has_any_column_privilege(role_name, 'public.user_session_devices', 'INSERT')
       or pg_catalog.has_any_column_privilege(role_name, 'public.user_session_devices', 'UPDATE')
       or pg_catalog.has_table_privilege(role_name, 'public.user_session_devices', 'DELETE, TRUNCATE, TRIGGER')
       or pg_catalog.has_function_privilege(role_name, 'public.prune_user_session_devices(uuid)', 'EXECUTE')
       or pg_catalog.has_function_privilege(role_name, 'public.runtime_confirm_password_rotation(uuid,uuid)', 'EXECUTE')
       or pg_catalog.has_function_privilege(role_name, 'public.support_resolve_cached_app_channel(text)', 'EXECUTE')
       or pg_catalog.has_function_privilege(role_name, 'public.support_resolve_cached_app_channel(text,text)', 'EXECUTE')
       or pg_catalog.has_function_privilege(role_name, 'public.support_apps_prune_expired(uuid)', 'EXECUTE')
  ) or not pg_catalog.has_table_privilege('authenticated', 'public.user_session_devices', 'SELECT')
    or not pg_catalog.has_function_privilege('service_role', 'public.prune_user_session_devices(uuid)', 'EXECUTE')
    or not pg_catalog.has_function_privilege('service_role', 'public.support_resolve_cached_app_channel(text,text)', 'EXECUTE')
    or not pg_catalog.has_function_privilege('service_role', 'public.runtime_confirm_password_rotation(uuid,uuid)', 'EXECUTE') then
    raise exception 'runtime_role_integrity_unexpected_effective_acl';
  end if;
end;
$$;

commit;
