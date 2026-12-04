-- Projection of the auth/profile/session relations audited in the three runtimes.
-- The runner supplies only paths to existing repository migrations.
\set ON_ERROR_STOP on

DO $$ BEGIN
  IF current_database() NOT IN ('runtime_role_fixture_dev','runtime_role_fixture_staging','runtime_role_fixture_prod') THEN
    RAISE EXCEPTION 'This fixture may only run in its own disposable database';
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'supabase_auth_admin') THEN CREATE ROLE supabase_auth_admin NOLOGIN; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticator') THEN CREATE ROLE authenticator NOLOGIN NOINHERIT; END IF;
END $$;

GRANT anon, authenticated, service_role TO authenticator;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role, supabase_auth_admin;
CREATE SCHEMA auth;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role, supabase_auth_admin;

CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb);
$$;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(auth.jwt() ->> 'sub', '')::uuid;
$$;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$
  SELECT nullif(auth.jwt() ->> 'role', '');
$$;

CREATE TABLE auth.users (
  id uuid PRIMARY KEY,
  email text,
  phone text,
  email_confirmed_at timestamptz,
  deleted_at timestamptz,
  banned_until timestamptz,
  encrypted_password text,
  recovery_token text NOT NULL DEFAULT '',
  raw_user_meta_data jsonb NOT NULL DEFAULT '{}'::jsonb,
  raw_app_meta_data jsonb NOT NULL DEFAULT '{}'::jsonb
);
GRANT SELECT, INSERT, UPDATE, DELETE ON auth.users TO supabase_auth_admin;

CREATE SCHEMA supabase_migrations;
CREATE TABLE supabase_migrations.schema_migrations (
  version text PRIMARY KEY, name text, statements text[]
);

CREATE TABLE public.tenants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.tenants (id,name) VALUES
  ('10000000-0000-4000-8000-000000000001','ReferidosAPP'),
  ('10000000-0000-4000-8000-000000000002','Fixture other tenant');

CREATE TABLE public.usuarios (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  id_auth uuid UNIQUE,
  tenant_id uuid NOT NULL REFERENCES public.tenants(id),
  public_id text UNIQUE,
  email text NOT NULL UNIQUE,
  email_verificado boolean NOT NULL DEFAULT false,
  role text NOT NULL,
  account_status text NOT NULL DEFAULT 'pending'
    CHECK (account_status IN ('active','pending','expired','blocked','suspended','deleted')),
  nombre text,
  apellido text,
  telefono text,
  cedula text,
  fecha_nacimiento date,
  genero text,
  verification_status text DEFAULT 'not_started',
  cliente_profile_skipped boolean DEFAULT false,
  cliente_address_skipped boolean DEFAULT false,
  terms_accepted boolean DEFAULT false,
  privacy_accepted boolean DEFAULT false,
  has_password boolean DEFAULT false,
  must_change_password boolean DEFAULT false
);
ALTER TABLE public.usuarios ENABLE ROW LEVEL SECURITY;
GRANT SELECT,INSERT,UPDATE,DELETE ON public.usuarios TO anon,authenticated,service_role;

CREATE POLICY usuarios_insert_self ON public.usuarios FOR INSERT TO authenticated
  WITH CHECK (id_auth = auth.uid());
CREATE POLICY usuarios_select_self ON public.usuarios FOR SELECT TO authenticated
  USING (id_auth = auth.uid());
CREATE POLICY usuarios_update_self ON public.usuarios FOR UPDATE TO authenticated
  USING (id_auth = auth.uid()) WITH CHECK (id_auth = auth.uid());

CREATE FUNCTION public.is_admin() RETURNS boolean LANGUAGE sql SECURITY DEFINER
SET search_path = public AS $$
  SELECT EXISTS (SELECT FROM public.usuarios WHERE id_auth = auth.uid() AND role = 'admin');
$$;
CREATE POLICY usuarios_select_admin ON public.usuarios FOR SELECT TO authenticated USING (public.is_admin());
CREATE POLICY usuarios_update_admin ON public.usuarios FOR UPDATE TO authenticated
  USING (public.is_admin()) WITH CHECK (public.is_admin());

CREATE FUNCTION public.user_public_id_prefix(p_role text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE lower(coalesce(p_role,''))
    WHEN 'negocio' THEN 'NEG' WHEN 'admin' THEN 'ADM' WHEN 'soporte' THEN 'SUP'
    WHEN 'dev' THEN 'DEV' WHEN 'empleado' THEN 'EMP' ELSE 'USR' END;
$$;
CREATE FUNCTION public.set_user_public_id() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF NEW.public_id IS NULL OR btrim(NEW.public_id) = '' THEN
    NEW.public_id := public.user_public_id_prefix(NEW.role) || '-' || left(gen_random_uuid()::text, 8);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_usuarios_public_id BEFORE INSERT ON public.usuarios
  FOR EACH ROW EXECUTE FUNCTION public.set_user_public_id();

\ir :tenant_migration

CREATE TABLE public.support_agent_profiles (
  user_id uuid PRIMARY KEY REFERENCES public.usuarios(id) ON DELETE CASCADE
);
ALTER TABLE public.support_agent_profiles ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON public.support_agent_profiles TO authenticated;
CREATE POLICY fixture_support_agent_own ON public.support_agent_profiles
  FOR SELECT TO authenticated USING (EXISTS (
    SELECT 1 FROM public.usuarios u WHERE u.id=user_id AND u.id_auth=auth.uid()
  ));

CREATE TABLE public.support_apps (
  tenant_id uuid NOT NULL REFERENCES public.tenants(id),
  app_key text NOT NULL DEFAULT 'referidos_app',
  app_code text NOT NULL DEFAULT 'referidos-pwa',
  display_name text NOT NULL DEFAULT 'Fixture app',
  origin_source_default text NOT NULL DEFAULT 'user',
  aliases text[] NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT now(),
  is_active boolean NOT NULL,
  purge_after timestamptz
);
ALTER TABLE public.support_apps ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON public.support_apps TO service_role;
CREATE FUNCTION public.support_normalize_app_key(p_value text, p_fallback text)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE lower(btrim(p_value))
    WHEN 'landing' THEN 'prelaunch_web'
    WHEN 'android' THEN 'android_app'
    WHEN 'pwa' THEN 'referidos_app'
    ELSE coalesce(nullif(lower(btrim(p_value)),''),p_fallback)
  END
$$;
CREATE FUNCTION public.current_usuario_tenant_id() RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT tenant_id FROM public.usuarios WHERE id_auth = auth.uid();
$$;

-- The old observability policy checks the stored role independently of is_admin/is_support.
CREATE FUNCTION public.obs_is_support() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (SELECT FROM public.usuarios WHERE id_auth = auth.uid() AND role = 'soporte');
$$;
CREATE TABLE public.obs_policy_rules (enabled boolean NOT NULL);
INSERT INTO public.obs_policy_rules VALUES (true);
ALTER TABLE public.obs_policy_rules ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON public.obs_policy_rules TO authenticated;
CREATE POLICY fixture_obs_policy_read ON public.obs_policy_rules FOR SELECT TO authenticated
  USING (public.obs_is_support());

-- Definer signatures reproduce the DEV ACL. Fixture bodies are inert.
CREATE FUNCTION public.support_cleanup() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN RETURN; END $$;
CREATE FUNCTION public.obs_upsert_issue(uuid, text, text, text, timestamptz, text) RETURNS uuid
LANGUAGE sql SECURITY DEFINER AS $$ SELECT $1 $$;
CREATE FUNCTION public.obs_upsert_error_catalog(uuid, text, uuid, text, text, text, jsonb, timestamptz)
RETURNS uuid LANGUAGE sql SECURITY DEFINER AS $$ SELECT $1 $$;
GRANT EXECUTE ON FUNCTION public.support_cleanup(),
  public.obs_upsert_issue(uuid,text,text,text,timestamptz,text),
  public.obs_upsert_error_catalog(uuid,text,uuid,text,text,text,jsonb,timestamptz)
  TO public, anon, authenticated, service_role;

CREATE TABLE public.ops_sync_runtime_config (placeholder boolean);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.ops_sync_runtime_config TO authenticated, service_role;
ALTER TABLE public.ops_sync_runtime_config ENABLE ROW LEVEL SECURITY;
CREATE POLICY fixture_config_staff_select ON public.ops_sync_runtime_config
  FOR SELECT TO authenticated USING (true);
CREATE FUNCTION public.ops_sync_upsert_runtime_config(text, text, boolean, text)
RETURNS boolean LANGUAGE sql SECURITY DEFINER AS $$ SELECT true $$;
GRANT EXECUTE ON FUNCTION public.ops_sync_upsert_runtime_config(text, text, boolean, text)
  TO authenticated, service_role;

-- Inert dispatchers model the hosted grants without a network extension.
CREATE FUNCTION public.support_macros_trigger_cold_dispatch()
RETURNS bigint LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1::bigint $$;
CREATE FUNCTION public.ops_sync_trigger_cold_dispatch()
RETURNS bigint LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1::bigint $$;
GRANT EXECUTE ON FUNCTION public.support_macros_trigger_cold_dispatch(), public.ops_sync_trigger_cold_dispatch()
  TO public, anon, authenticated, service_role;

CREATE SCHEMA extensions;
CREATE FUNCTION public.touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END
$$;
\ir :versioning_system
\ir :versioning_deploy_gate
\ir :versioning_request_env_guard
\ir :versioning_finalize

CREATE FUNCTION public.ensure_support_agent_profile() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF lower(coalesce(NEW.role, '')) IN ('soporte', 'support') THEN
    INSERT INTO public.support_agent_profiles(user_id) VALUES (NEW.id) ON CONFLICT (user_id) DO NOTHING;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_support_agent_profile AFTER INSERT OR UPDATE OF role ON public.usuarios
  FOR EACH ROW EXECUTE FUNCTION public.ensure_support_agent_profile();

CREATE TABLE public.codigos_registro (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE,
  role text NOT NULL,
  expires_at timestamptz,
  used_at timestamptz,
  revoked_at timestamptz,
  created_by uuid REFERENCES public.usuarios(id),
  used_by_user_id uuid REFERENCES public.usuarios(id)
);
ALTER TABLE public.codigos_registro ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.codigos_registro TO service_role;

CREATE FUNCTION public.sync_auth_user_to_usuarios() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  UPDATE public.usuarios SET email_verificado = NEW.email_confirmed_at IS NOT NULL WHERE id_auth = NEW.id;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_sync_auth_user_to_usuarios AFTER UPDATE OF email_confirmed_at ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.sync_auth_user_to_usuarios();

\if :legacy_dev
  CREATE FUNCTION public.sync_auth_user_profile() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = public AS $$
  BEGIN
    UPDATE public.usuarios SET email = NEW.email,
      telefono = coalesce(NEW.raw_user_meta_data ->> 'telefono', NEW.phone, telefono),
      nombre = coalesce(NEW.raw_user_meta_data ->> 'nombre', nombre)
    WHERE id_auth = NEW.id;
    RETURN NEW;
  END $$;
\else
  CREATE FUNCTION public.sync_auth_user_profile() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = public AS $$
  BEGIN
    UPDATE public.usuarios SET email = NEW.email,
      telefono = coalesce(NEW.raw_user_meta_data ->> 'telefono', NEW.phone, telefono),
      nombre = coalesce(NEW.raw_user_meta_data ->> 'nombre', nombre),
      role = coalesce(NEW.raw_user_meta_data ->> 'role', role)
    WHERE id_auth = NEW.id;
    RETURN NEW;
  END $$;
\endif
CREATE TRIGGER trg_sync_auth_user_profile AFTER UPDATE OF email, phone, raw_user_meta_data ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.sync_auth_user_profile();

\ir :session_migration
\ir :session_metadata_migration
GRANT SELECT, INSERT, UPDATE, DELETE ON public.user_session_devices TO anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.prune_user_session_devices(uuid) TO anon,authenticated;
\if :legacy_dev
  -- DEV kept the original table grants and writable label policy in its 20260208 slot.
\else
  \ir :session_hardening_migration
\endif
CREATE POLICY user_session_devices_session_guard ON public.user_session_devices AS RESTRICTIVE
  FOR SELECT TO authenticated USING (auth.uid() = user_id AND public.current_jwt_session_id() IS NOT NULL);

-- Patches run after fixture setup. Test assertions execute under the caller role.
CREATE SCHEMA testkit;
GRANT USAGE ON SCHEMA testkit TO anon,authenticated,service_role,supabase_auth_admin;
CREATE FUNCTION testkit.assert_true(condition boolean, description text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF condition IS DISTINCT FROM true THEN RAISE EXCEPTION 'assertion failed: %', description; END IF;
END $$;
CREATE FUNCTION testkit.expect_denied(statement text, description text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE statement;
  EXCEPTION WHEN insufficient_privilege OR invalid_parameter_value OR check_violation OR raise_exception THEN
    RETURN;
  END;
  RAISE EXCEPTION 'statement unexpectedly accepted: %', description;
END $$;
CREATE FUNCTION testkit.set_claims(user_id uuid, session_id uuid, jwt_role text DEFAULT 'authenticated')
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claims', jsonb_build_object('role',jwt_role,'sub',user_id,'session_id',session_id)::text, true);
END $$;

INSERT INTO auth.users(id,email,email_confirmed_at,encrypted_password)
VALUES ('20000000-0000-4000-8000-000000000098','existing@fixture.invalid',now(),'offline-password-placeholder');
INSERT INTO public.usuarios(id,id_auth,tenant_id,public_id,email,role,account_status,email_verificado)
VALUES ('40000000-0000-4000-8000-000000000098','20000000-0000-4000-8000-000000000098',
  '10000000-0000-4000-8000-000000000002','SUP-existing-offline','existing@fixture.invalid','soporte','suspended',true);

DO $$ BEGIN
  PERFORM testkit.assert_true(
    has_table_privilege('authenticated','public.user_session_devices','UPDATE')
      = (current_database() = 'runtime_role_fixture_dev'),
    'fixture reproduces pre-patch runtime device ACL');
  PERFORM testkit.assert_true(
    has_function_privilege('anon','public.prune_user_session_devices(uuid)','EXECUTE')
      AND has_column_privilege('authenticated','public.usuarios','role','UPDATE'),
    'fixture reproduces pre-patch purge and role grants');
  PERFORM testkit.assert_true(
    NOT has_table_privilege('anon','public.codigos_registro','TRIGGER')
      AND NOT has_table_privilege('authenticated','public.codigos_registro','TRIGGER')
      AND has_table_privilege('service_role','public.codigos_registro','SELECT'),
    'fixture preserves the invitation table as server-only');
END $$;
