-- Ejecutar únicamente contra el proyecto DEV btvrtxdizqsqrzdsgvsj por una conexión
-- de solo lectura. El ref esperado es una etiqueta, no verifica la conexión.
-- En la API Supabase con read_only=true, enviar cada WITH/SELECT por separado.
-- Revisar primero el catálogo. Si faltan tablas o permisos, detener la evaluación.
-- Se devuelven metadatos del catálogo y agregados. No se devuelven filas de perfil,
-- identificadores de usuarios, emails, tokens, cuerpos SQL ni hashes de contraseñas.
begin transaction isolation level repeatable read read only;
set local search_path = pg_catalog;
set local lock_timeout = '3s';
set local statement_timeout = '20s';

-- 1. Catálogo, permisos efectivos y huellas para cotejar antes y después.
-- La ACL efectiva es previa a RLS. El rol de lectura y el operador pueden diferir.
with expected_roles(role_name) as (
  values ('anon'), ('authenticated'), ('authenticator'), ('service_role'),
         ('postgres'), ('supabase_admin'), ('supabase_auth_admin'),
         ('supabase_read_only_user')
), roles as (
  select e.role_name, r.oid, r.rolinherit, r.rolsuper, r.rolbypassrls, r.rolcanlogin
  from expected_roles e
  left join pg_catalog.pg_roles r on r.rolname = e.role_name
), expected_relations(schema_name, relation_name, required_columns) as (
  values
    ('public', 'usuarios', array['id', 'id_auth', 'tenant_id', 'public_id', 'email',
      'email_verificado', 'role', 'account_status', 'nombre', 'apellido', 'telefono',
      'has_password', 'must_change_password']),
    ('public', 'user_session_devices',
      array['user_id', 'session_id', 'revoked_at', 'last_seen_at']),
    ('public', 'tenants', array['id', 'name', 'status']),
    ('auth', 'users', array['id', 'email', 'phone', 'raw_user_meta_data',
      'email_confirmed_at', 'encrypted_password', 'recovery_token', 'deleted_at', 'banned_until']),
    ('supabase_migrations', 'schema_migrations', array['version'])
), relations as (
  select e.*, n.oid as schema_oid, c.oid as relation_oid,
         c.relkind, c.relowner, c.relrowsecurity, c.relforcerowsecurity, c.relacl
  from expected_relations e
  left join pg_catalog.pg_namespace n on n.nspname = e.schema_name
  left join pg_catalog.pg_class c on c.relnamespace = n.oid and c.relname = e.relation_name
), columns as (
  select r.schema_name, r.relation_name, r.relation_oid, a.attnum,
         a.attname, a.attnotnull, a.attidentity, a.attgenerated, a.attacl,
         pg_catalog.format_type(a.atttypid, a.atttypmod) as data_type,
         pg_catalog.pg_get_expr(d.adbin, d.adrelid) as default_expression
  from relations r
  join pg_catalog.pg_attribute a on a.attrelid = r.relation_oid
    and a.attnum > 0 and not a.attisdropped
  left join pg_catalog.pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
), expected_functions(signature, required_for_patch) as (
  values ('auth.uid()', true),
         ('public.sync_auth_user_profile()', false),
         ('public.sync_auth_user_to_usuarios()', false),
         ('public.handle_new_user()', false),
         ('public.set_usuarios_tenant_id_before_insert()', true),
         ('public.resolve_default_tenant_id()', true),
         ('public.set_user_public_id()', true),
         ('public.is_current_session_valid()', true),
         ('public.prune_user_session_devices(uuid)', true),
         ('public.runtime_sync_completed_password_change()', false),
         ('public.runtime_current_profile_auth_facts()', false),
         ('public.runtime_guard_usuario_authority()', false)
), functions as (
  select e.*, p.oid, p.proowner, p.prosecdef, p.provolatile, p.proacl,
         pg_catalog.pg_get_functiondef(p.oid) as definition
  from expected_functions e
  left join pg_catalog.pg_proc p on p.oid = pg_catalog.to_regprocedure(e.signature)
), facts(area, object, details) as (
  select 'connection', 'dev_expected', jsonb_build_object(
    'expected_project_ref', 'btvrtxdizqsqrzdsgvsj',
    'database', current_database(),
    'session_user', session_user,
    'current_user', current_user,
    'selected_role', current_setting('role', true),
    'transaction_read_only', current_setting('transaction_read_only'),
    'server_version_num', current_setting('server_version_num'),
    'observed_at_utc', now() at time zone 'UTC'
  )
  union all
  select 'role', r.role_name, jsonb_build_object(
    'present', r.oid is not null,
    'can_login', r.rolcanlogin,
    'inherit', r.rolinherit,
    'superuser', r.rolsuper,
    'bypasses_rls', r.rolbypassrls,
    'role_memberships', coalesce((
      select jsonb_agg(m.rolname order by m.rolname)
      from pg_catalog.pg_auth_members x
      join pg_catalog.pg_roles m on m.oid = x.roleid
      where x.member = r.oid
    ), '[]'::jsonb)
  )
  from roles r
  union all
  select 'schema', n.nspname, jsonb_build_object(
    'owner', pg_catalog.pg_get_userbyid(n.nspowner),
    'public_usage', exists (
      select 1
      from pg_catalog.aclexplode(coalesce(n.nspacl, pg_catalog.acldefault('n', n.nspowner))) grant_row
      where grant_row.grantee = 0 and grant_row.privilege_type = 'USAGE'
    ),
    'usage_by_role', coalesce((
      select jsonb_object_agg(r.role_name, pg_catalog.has_schema_privilege(r.oid, n.oid, 'USAGE'))
      from roles r where r.oid is not null
    ), '{}'::jsonb),
    'create_by_role', coalesce((
      select jsonb_object_agg(r.role_name, pg_catalog.has_schema_privilege(r.oid, n.oid, 'CREATE'))
      from roles r where r.oid is not null
    ), '{}'::jsonb)
  )
  from pg_catalog.pg_namespace n
  where n.nspname in ('public', 'auth', 'supabase_migrations')
  union all
  select 'relation', r.schema_name || '.' || r.relation_name, jsonb_build_object(
    'present', r.relation_oid is not null,
    'kind', r.relkind,
    'owner', pg_catalog.pg_get_userbyid(r.relowner),
    'rls_enabled', r.relrowsecurity,
    'rls_forced', r.relforcerowsecurity,
    'reader_has_table_select', pg_catalog.has_table_privilege(r.relation_oid, 'SELECT'),
    'reader_can_create_trigger', pg_catalog.has_table_privilege(r.relation_oid, 'TRIGGER'),
    'reader_has_owner_privileges', pg_catalog.pg_has_role(r.relowner, 'USAGE'),
    'missing_required_columns', coalesce((
      select jsonb_agg(wanted.column_name order by wanted.column_name)
      from unnest(r.required_columns) wanted(column_name)
      where not exists (
        select 1 from columns c
        where c.relation_oid = r.relation_oid and c.attname = wanted.column_name
      )
    ), '[]'::jsonb),
    'table_acl', coalesce((
      select jsonb_agg(jsonb_build_object(
        'grantee', case when acl.grantee = 0 then 'PUBLIC' else pg_catalog.pg_get_userbyid(acl.grantee) end,
        'privilege', acl.privilege_type,
        'grantable', acl.is_grantable
      ) order by acl.grantee, acl.privilege_type)
      from pg_catalog.aclexplode(coalesce(r.relacl, pg_catalog.acldefault('r', r.relowner))) acl
    ), '[]'::jsonb)
  )
  from relations r
  union all
  select 'column', c.schema_name || '.' || c.relation_name || '.' || c.attname,
    jsonb_build_object(
      'type', c.data_type,
      'not_null', c.attnotnull,
      'identity', c.attidentity,
      'generated', c.attgenerated,
      'has_default', c.default_expression is not null,
      'default_sha256', encode(sha256(convert_to(c.default_expression, 'UTF8')), 'hex'),
      'column_acl', coalesce((
        select jsonb_agg(jsonb_build_object(
          'grantee', case when acl.grantee = 0 then 'PUBLIC' else pg_catalog.pg_get_userbyid(acl.grantee) end,
          'privilege', acl.privilege_type
        ) order by acl.grantee, acl.privilege_type)
        from pg_catalog.aclexplode(c.attacl) acl
      ), '[]'::jsonb)
    )
  from columns c
  where (c.schema_name = 'public' and c.relation_name in ('usuarios', 'user_session_devices'))
     or (c.schema_name = 'auth' and c.relation_name = 'users'
         and c.attname in ('encrypted_password', 'recovery_token'))
  union all
  select 'effective_acl', r.schema_name || '.' || r.relation_name || '.' || a.role_name,
    jsonb_build_object(
      'schema_usage', pg_catalog.has_schema_privilege(a.oid, r.schema_oid, 'USAGE'),
      'select', pg_catalog.has_table_privilege(a.oid, r.relation_oid, 'SELECT'),
      'insert_table', pg_catalog.has_table_privilege(a.oid, r.relation_oid, 'INSERT'),
      'update_table', pg_catalog.has_table_privilege(a.oid, r.relation_oid, 'UPDATE'),
      'delete', pg_catalog.has_table_privilege(a.oid, r.relation_oid, 'DELETE'),
      'truncate', pg_catalog.has_table_privilege(a.oid, r.relation_oid, 'TRUNCATE'),
      'trigger', pg_catalog.has_table_privilege(a.oid, r.relation_oid, 'TRIGGER'),
      'has_owner_privileges', pg_catalog.pg_has_role(a.oid, r.relowner, 'USAGE'),
      'insert_columns', coalesce((
        select jsonb_agg(c.attname order by c.attnum)
        from columns c where c.relation_oid = r.relation_oid
          and pg_catalog.has_column_privilege(a.oid, c.relation_oid, c.attnum, 'INSERT')
      ), '[]'::jsonb),
      'update_columns', coalesce((
        select jsonb_agg(c.attname order by c.attnum)
        from columns c where c.relation_oid = r.relation_oid
          and pg_catalog.has_column_privilege(a.oid, c.relation_oid, c.attnum, 'UPDATE')
      ), '[]'::jsonb)
    )
  from relations r cross join roles a
  where r.relation_oid is not null and a.oid is not null
    and ((r.schema_name = 'public' and r.relation_name in ('usuarios', 'user_session_devices'))
      or (r.schema_name = 'auth' and r.relation_name = 'users'))
  union all
  select 'policy', r.schema_name || '.' || r.relation_name || '.' || p.polname, jsonb_build_object(
    'command', case p.polcmd when 'r' then 'SELECT' when 'a' then 'INSERT'
      when 'w' then 'UPDATE' when 'd' then 'DELETE' else 'ALL' end,
    'permissive', p.polpermissive,
    'roles', (
      select jsonb_agg(case when x.role_oid = 0 then 'PUBLIC' else pg_catalog.pg_get_userbyid(x.role_oid) end
        order by x.role_oid)
      from unnest(p.polroles) x(role_oid)
    ),
    'uses_current_session_guard',
      concat_ws(' ', pg_catalog.pg_get_expr(p.polqual, p.polrelid),
        pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid)) like '%is_current_session_valid%',
    'using_sha256', encode(sha256(convert_to(pg_catalog.pg_get_expr(p.polqual, p.polrelid), 'UTF8')), 'hex'),
    'with_check_sha256',
      encode(sha256(convert_to(pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid), 'UTF8')), 'hex')
  )
  from relations r join pg_catalog.pg_policy p on p.polrelid = r.relation_oid
  union all
  select 'trigger', r.schema_name || '.' || r.relation_name || '.' || t.tgname, jsonb_build_object(
    'enabled_mode', t.tgenabled,
    'function', n.nspname || '.' || p.proname,
    'function_owner', pg_catalog.pg_get_userbyid(p.proowner),
    'function_security_definer', p.prosecdef,
    'trigger_sha256', encode(sha256(convert_to(pg_catalog.pg_get_triggerdef(t.oid), 'UTF8')), 'hex'),
    'function_sha256', encode(sha256(convert_to(pg_catalog.pg_get_functiondef(p.oid), 'UTF8')), 'hex'),
    'reads_role_from_user_metadata',
      pg_catalog.pg_get_functiondef(p.oid) ~* 'raw_user_meta_data[[:space:]]*->>[[:space:]]*''role'''
  )
  from relations r
  join pg_catalog.pg_trigger t on t.tgrelid = r.relation_oid and not t.tgisinternal
  join pg_catalog.pg_proc p on p.oid = t.tgfoid
  join pg_catalog.pg_namespace n on n.oid = p.pronamespace
  union all
  select 'function', f.signature, jsonb_build_object(
    'present', f.oid is not null,
    'required_for_patch', f.required_for_patch,
    'owner', pg_catalog.pg_get_userbyid(f.proowner),
    'security_definer', f.prosecdef,
    'volatility', f.provolatile,
    'reader_has_owner_privileges', pg_catalog.pg_has_role(f.proowner, 'USAGE'),
    'definition_sha256', encode(sha256(convert_to(f.definition, 'UTF8')), 'hex'),
    'reads_role_from_user_metadata',
      f.definition ~* 'raw_user_meta_data[[:space:]]*->>[[:space:]]*''role''',
    'public_execute', exists (
      select 1
      from pg_catalog.aclexplode(coalesce(f.proacl, pg_catalog.acldefault('f', f.proowner))) acl
      where acl.grantee = 0 and acl.privilege_type = 'EXECUTE'
    ),
    'execute_by_role', coalesce((
      select jsonb_object_agg(r.role_name, pg_catalog.has_function_privilege(r.oid, f.oid, 'EXECUTE'))
      from roles r where r.oid is not null and f.oid is not null
    ), '{}'::jsonb)
  )
  from functions f
)
select area, object, details
from facts
order by area, object;

-- 2. Perfiles y sesiones. El permiso para leer auth.users debe existir.
-- La presencia de contraseña en Auth se expresa sólo como un booleano agregado.
with profiles as (
  select case
           when u.role::text in ('admin', 'soporte', 'support', 'dev', 'empleado', 'cliente', 'negocio')
             then u.role::text
           when nullif(btrim(u.role::text), '') is null then 'sin_rol'
           else 'otro'
         end as role_bucket,
         case when u.account_status::text in ('active', 'pending', 'expired', 'blocked', 'suspended', 'deleted')
              then u.account_status::text else 'otro_estado' end as status_bucket,
         lower(btrim(u.role::text)) in ('admin', 'soporte', 'support', 'dev', 'empleado')
           and u.role::text is distinct from lower(btrim(u.role::text)) as noncanonical_privileged_role,
         a.id is not null as auth_linked,
         a.id is not null and (a.deleted_at is not null or coalesce(a.banned_until > now(), false))
           as auth_deleted_or_banned,
         coalesce(a.raw_user_meta_data ? 'role', false) as auth_role_metadata_present,
         t.id is not null and t.status = 'active' as tenant_active,
         lower(btrim(u.email)) is distinct from lower(btrim(a.email)) as email_mismatch,
         a.email_confirmed_at is not null as auth_email_confirmed,
         u.email_verificado is true as profile_email_verified,
         nullif(a.encrypted_password, '') is not null as auth_password_present,
         case when jsonb_typeof(to_jsonb(u)->'has_password') = 'boolean'
              then to_jsonb(u)->'has_password' = 'true'::jsonb end as profile_password_flag,
         case when jsonb_typeof(to_jsonb(u)->'must_change_password') = 'boolean'
              then to_jsonb(u)->'must_change_password' = 'true'::jsonb end as must_change_password_flag
  from public.usuarios u
  left join auth.users a on a.id = u.id_auth
  left join public.tenants t on t.id = u.tenant_id
), grouped as (
  select role_bucket, status_bucket, count(*) as profiles,
         count(*) filter (where noncanonical_privileged_role) as noncanonical_privileged_role,
         count(*) filter (where not auth_linked) as missing_auth_user,
         count(*) filter (where auth_deleted_or_banned) as auth_deleted_or_banned,
         count(*) filter (where auth_role_metadata_present) as auth_role_metadata_present,
         count(*) filter (where tenant_active is not true) as invalid_or_inactive_tenant,
         count(*) filter (where auth_linked and email_mismatch) as email_mismatch,
         count(*) filter (where auth_linked and profile_email_verified and not auth_email_confirmed)
           as verified_flag_without_auth_confirmation,
         count(*) filter (where auth_linked and auth_email_confirmed and not profile_email_verified)
           as auth_confirmation_without_verified_flag,
         count(*) filter (where auth_linked and auth_password_present) as auth_password_present,
         count(*) filter (where profile_password_flag) as profile_password_flag_true,
         count(*) filter (where must_change_password_flag) as must_change_password_flag_true,
         count(*) filter (where profile_password_flag is null) as profile_password_flag_unavailable,
         count(*) filter (where must_change_password_flag is null) as must_change_password_flag_unavailable,
         count(*) filter (where auth_linked and profile_password_flag is true and not auth_password_present)
           as profile_password_flag_without_auth_password,
         count(*) filter (where auth_linked and profile_password_flag is false and auth_password_present)
           as auth_password_without_profile_password_flag
  from profiles
  group by role_bucket, status_bucket
), sessions as (
  select count(*) as total,
         count(*) filter (where revoked_at is null) as not_marked_revoked,
         count(*) filter (where revoked_at is not null) as marked_revoked
  from public.user_session_devices
)
select current_setting('transaction_read_only') as transaction_read_only,
       coalesce((select jsonb_agg(to_jsonb(g) order by g.role_bucket, g.status_bucket) from grouped g),
                '[]'::jsonb) as profile_counts,
       (select to_jsonb(s) from sessions s) as device_session_counts;

-- 3. Historial. Comparar las huellas sólo con otro resultado de esta misma consulta.
-- Una versión registrada no acredita el contenido del archivo SQL de Git.
with history as (
  select version::text as migration_version, to_jsonb(h) as migration
  from supabase_migrations.schema_migrations h
), tracked as (
  select migration_version,
         migration->>'name' is not null as has_name,
         jsonb_typeof(migration->'statements') = 'array' as has_statement_array,
         case when jsonb_typeof(migration->'statements') = 'array'
              then jsonb_array_length(migration->'statements') end as statement_count,
         case when jsonb_typeof(migration->'statements') = 'array'
              then encode(sha256(convert_to((migration->'statements')::text, 'UTF8')), 'hex') end
           as statement_array_sha256
  from history
  where left(migration_version, 8) in ('20260206', '20260207', '20260208', '20260303', '20261202')
)
select current_setting('transaction_read_only') as transaction_read_only,
       (select count(*) from history) as recorded_migrations,
       (select max(migration_version) from history) as latest_recorded_version,
       exists (select 1 from history where migration_version = '20261202000001') as patch_version_recorded,
       coalesce((select jsonb_agg(to_jsonb(t) order by migration_version) from tracked t), '[]'::jsonb)
         as tracked_migrations;

rollback;
