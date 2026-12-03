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

-- GoTrue UpdatePassword escribe el hash y recovery_token en la misma
-- sentencia. El mantenimiento de hash al iniciar sesión escribe sólo el hash.
create or replace function public.runtime_sync_completed_password_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.usuarios
  set must_change_password = false, has_password = true
  where id_auth = new.id
    and (must_change_password is distinct from false or has_password is distinct from true);
  return new;
end;
$$;

revoke all on function public.runtime_sync_completed_password_change()
  from public, anon, authenticated, service_role;

drop trigger if exists trg_runtime_sync_completed_password_change on auth.users;
create trigger trg_runtime_sync_completed_password_change
after update of recovery_token on auth.users
for each row
when (old.encrypted_password is distinct from new.encrypted_password
      and nullif(new.encrypted_password, '') is not null)
execute function public.runtime_sync_completed_password_change();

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
    -- La activación existente y el alta de personal siguen siendo operaciones servidor.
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

  if new.must_change_password is distinct from old.must_change_password then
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
revoke execute on function public.prune_user_session_devices(uuid)
  from public, anon, authenticated;
grant execute on function public.prune_user_session_devices(uuid) to service_role;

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
  ) or not pg_catalog.has_table_privilege('authenticated', 'public.user_session_devices', 'SELECT')
    or not pg_catalog.has_function_privilege('service_role', 'public.prune_user_session_devices(uuid)', 'EXECUTE') then
    raise exception 'runtime_role_integrity_unexpected_effective_acl';
  end if;
end;
$$;

commit;
