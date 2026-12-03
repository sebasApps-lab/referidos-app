\set ON_ERROR_STOP on
\pset tuples_only on

BEGIN;

SELECT testkit.assert_true((SELECT id='40000000-0000-4000-8000-000000000098'
  AND tenant_id='10000000-0000-4000-8000-000000000002' AND public_id='SUP-existing-offline'
  AND role='soporte' AND account_status='suspended' AND email_verificado
  FROM public.usuarios WHERE id_auth='20000000-0000-4000-8000-000000000098'),
  'applying the patch preserves an existing privileged profile and its tenant');

INSERT INTO auth.users(id,email,phone,email_confirmed_at,encrypted_password) VALUES
  ('20000000-0000-4000-8000-000000000001','client@fixture.invalid',NULL,now(),'offline-password-placeholder'),
  ('20000000-0000-4000-8000-000000000002','business@fixture.invalid',NULL,now(),'offline-password-placeholder'),
  ('20000000-0000-4000-8000-000000000003','admin@fixture.invalid',NULL,now(),'offline-password-placeholder'),
  ('20000000-0000-4000-8000-000000000004','staff@fixture.invalid',NULL,now(),'offline-password-placeholder'),
  ('20000000-0000-4000-8000-000000000005','revoked@fixture.invalid',NULL,now(),'offline-password-placeholder'),
  ('20000000-0000-4000-8000-000000000006','unregistered@fixture.invalid',NULL,now(),'offline-password-placeholder'),
  ('20000000-0000-4000-8000-000000000007','legacy@fixture.invalid',NULL,NULL,'offline-password-placeholder'),
  ('20000000-0000-4000-8000-000000000008','legacy-business@fixture.invalid',NULL,now(),'offline-password-placeholder');

INSERT INTO public.user_session_devices(user_id,session_id,device_id,revoked_at) VALUES
  ('20000000-0000-4000-8000-000000000001','30000000-0000-4000-8000-000000000001','fixture-client-device',NULL),
  ('20000000-0000-4000-8000-000000000002','30000000-0000-4000-8000-000000000002','fixture-business-device',NULL),
  ('20000000-0000-4000-8000-000000000003','30000000-0000-4000-8000-000000000003','fixture-admin-device',NULL),
  ('20000000-0000-4000-8000-000000000005','30000000-0000-4000-8000-000000000005','fixture-revoked-device',now()),
  ('20000000-0000-4000-8000-000000000007','30000000-0000-4000-8000-000000000007','fixture-legacy-device',NULL),
  ('20000000-0000-4000-8000-000000000008','30000000-0000-4000-8000-000000000008','fixture-legacy-business-device',NULL);

-- A registered ordinary caller can create only the historically supported self profile.
SET LOCAL ROLE authenticated;
SELECT testkit.set_claims('20000000-0000-4000-8000-000000000001','30000000-0000-4000-8000-000000000001');
SELECT testkit.assert_true(public.is_current_session_valid(), 'registered session remains valid');
SELECT testkit.assert_true(NOT EXISTS (SELECT FROM public.usuarios), 'Auth signup still leaves profile creation explicit');

DO $$
DECLARE forbidden_role text;
BEGIN
  FOREACH forbidden_role IN ARRAY ARRAY['admin','soporte','support','dev','empleado','unsupported'] LOOP
    PERFORM testkit.expect_denied(format(
      'INSERT INTO public.usuarios(id_auth,email,role,account_status) VALUES (%L,%L,%L,%L)',
      auth.uid(),'client@fixture.invalid',forbidden_role,'active'),
      'ordinary registration is denied for ' || forbidden_role);
  END LOOP;
END $$;

SELECT testkit.expect_denied($q$
  INSERT INTO public.usuarios(id_auth,email,role,account_status)
  VALUES (auth.uid(),'client@fixture.invalid','negocio','active')
$q$, 'public business activation cannot be set by the registrant');
SELECT testkit.expect_denied($q$
  INSERT INTO public.usuarios(id_auth,email,role,account_status)
  VALUES (auth.uid(),'client@fixture.invalid','cliente','pending')
$q$, 'historical client activation pairing is enforced');
SELECT testkit.expect_denied($q$
  INSERT INTO public.usuarios(id_auth,email,role,account_status)
  VALUES (auth.uid(),'unrelated@fixture.invalid','cliente','active')
$q$, 'profile email must equal the Auth email');
SELECT testkit.expect_denied($q$
  INSERT INTO public.usuarios(id_auth,email,role,account_status)
  VALUES ('20000000-0000-4000-8000-000000000006','unregistered@fixture.invalid','cliente','active')
$q$, 'no caller can register a different Auth identity');
SELECT testkit.expect_denied($q$
  INSERT INTO public.usuarios(id_auth,email,role,account_status,tenant_id)
  VALUES (auth.uid(),'client@fixture.invalid','cliente','active','10000000-0000-4000-8000-000000000002')
$q$, 'no cross-tenant selection in self registration');
SELECT testkit.expect_denied($q$
  INSERT INTO public.usuarios(id_auth,email,role,account_status,id)
  VALUES (auth.uid(),'client@fixture.invalid','cliente','active','40000000-0000-4000-8000-000000000001')
$q$, 'caller cannot assign a profile ID');
SELECT testkit.expect_denied($q$
  INSERT INTO public.usuarios(id_auth,email,role,account_status,public_id)
  VALUES (auth.uid(),'client@fixture.invalid','cliente','active','ADM-offline-fixture')
$q$, 'caller cannot assign a public ID');
SELECT testkit.expect_denied($q$
  INSERT INTO public.usuarios(id_auth,email,role,account_status,email_verificado)
  VALUES (auth.uid(),'client@fixture.invalid','cliente','active',true)
$q$, 'caller cannot forge profile verification');

WITH inserted AS (
  INSERT INTO public.usuarios(id_auth,email,nombre,role,account_status)
  VALUES (auth.uid(),'CLIENT@fixture.invalid','Client','cliente','active')
  RETURNING *
)
SELECT testkit.assert_true((SELECT role='cliente' AND account_status='active' AND id IS NOT NULL
       AND tenant_id='10000000-0000-4000-8000-000000000001' AND public_id LIKE 'USR-%'
       AND email='client@fixture.invalid' AND email_verificado
  FROM inserted), 'legacy client INSERT RETURNING * yields generated ids and the canonical tenant');

UPDATE public.usuarios SET nombre='Client updated', apellido='Fixture', telefono='local-placeholder',
  fecha_nacimiento='2000-01-01', genero='fixture', terms_accepted=true, privacy_accepted=true,
  cliente_profile_skipped=false, cliente_address_skipped=true
WHERE id_auth=auth.uid();
SELECT testkit.assert_true((SELECT nombre='Client updated' AND apellido='Fixture' AND cliente_address_skipped AND
  terms_accepted AND privacy_accepted FROM public.usuarios WHERE id_auth=auth.uid()),
  'legitimate profile editing and onboarding flags remain writable');

SELECT testkit.expect_denied($q$UPDATE public.usuarios SET role='admin' WHERE id_auth=auth.uid()$q$,
  'own profile role is immutable to an authenticated caller');
SELECT testkit.expect_denied($q$UPDATE public.usuarios SET account_status='blocked' WHERE id_auth=auth.uid()$q$,
  'own profile account status is not editable');
SELECT testkit.expect_denied($q$UPDATE public.usuarios SET id='40000000-0000-4000-8000-000000000002' WHERE id_auth=auth.uid()$q$,
  'own profile id is not editable');
SELECT testkit.expect_denied($q$UPDATE public.usuarios SET id_auth='20000000-0000-4000-8000-000000000006' WHERE id_auth=auth.uid()$q$,
  'own auth identity is immutable');
SELECT testkit.expect_denied($q$UPDATE public.usuarios SET tenant_id='10000000-0000-4000-8000-000000000002' WHERE id_auth=auth.uid()$q$,
  'own profile cannot move tenant');
SELECT testkit.expect_denied($q$UPDATE public.usuarios SET public_id='ADM-offline-fixture' WHERE id_auth=auth.uid()$q$,
  'own public identity is immutable');
SELECT testkit.expect_denied($q$UPDATE public.usuarios SET email='unrelated@fixture.invalid' WHERE id_auth=auth.uid()$q$,
  'email is managed by Auth');
SELECT testkit.expect_denied($q$UPDATE public.usuarios SET email_verificado=false WHERE id_auth=auth.uid()$q$,
  'own email confirmation cannot be written by the ordinary client');

-- Auth UPDATE uses the original trigger and still synchronizes contact fields.
RESET ROLE;
SET LOCAL ROLE supabase_auth_admin;
SELECT testkit.set_claims(NULL,NULL,'supabase_auth_admin');
UPDATE auth.users SET email='renamed-client@fixture.invalid', phone='fixture-phone',
  raw_user_meta_data='{"role":"admin","nombre":"Auth synced name"}'::jsonb
WHERE id='20000000-0000-4000-8000-000000000001';
UPDATE auth.users SET email_confirmed_at=NULL WHERE id='20000000-0000-4000-8000-000000000001';
UPDATE auth.users SET email_confirmed_at=now() WHERE id='20000000-0000-4000-8000-000000000001';
RESET ROLE;
SELECT testkit.assert_true((SELECT role='cliente' AND nombre='Auth synced name' AND telefono='fixture-phone'
  AND email='renamed-client@fixture.invalid' AND email_verificado
  FROM public.usuarios WHERE id_auth='20000000-0000-4000-8000-000000000001'),
  'Auth sync keeps contact and confirmation behavior while ignoring role metadata');

-- Only operator-authorized paths assign staff or promote an already registered profile manually.
SET LOCAL ROLE service_role;
SELECT testkit.set_claims(NULL,NULL,'service_role');
INSERT INTO public.usuarios(id_auth,email,nombre,role,account_status,must_change_password,email_verificado)
VALUES ('20000000-0000-4000-8000-000000000004','staff@fixture.invalid','Staff','soporte','active',true,true);
RESET ROLE;
SELECT testkit.assert_true(EXISTS(SELECT FROM public.support_agent_profiles sp JOIN public.usuarios u ON u.id=sp.user_id
  WHERE u.id_auth='20000000-0000-4000-8000-000000000004' AND u.role='soporte' AND u.must_change_password),
  'support provisioning preserves authorized role, password flag and profile side effect');

INSERT INTO public.usuarios(id_auth,email,role,account_status)
VALUES ('20000000-0000-4000-8000-000000000003','admin@fixture.invalid','cliente','active');
UPDATE public.usuarios SET role='admin' WHERE id_auth='20000000-0000-4000-8000-000000000003';
SELECT testkit.assert_true((SELECT role='admin' FROM public.usuarios
  WHERE id_auth='20000000-0000-4000-8000-000000000003'), 'manual operator role promotion retains an authorized path');

SET LOCAL ROLE authenticated;
SELECT testkit.set_claims('20000000-0000-4000-8000-000000000003','30000000-0000-4000-8000-000000000003');
SELECT testkit.assert_true(public.is_admin(), 'legitimate admin role is still recognized');
SELECT testkit.expect_denied($q$
  UPDATE public.usuarios SET role='admin' WHERE id_auth='20000000-0000-4000-8000-000000000001'
$q$, 'an app admin on the ordinary client path cannot assign role');
SELECT testkit.expect_denied($q$
  UPDATE public.usuarios SET account_status='blocked' WHERE id_auth='20000000-0000-4000-8000-000000000001'
$q$, 'an app admin still cannot mutate protected status through direct client UPDATE');
RESET ROLE;

-- The historical business flow creates pending, consumes an invite in Edge service context and activates privately.
INSERT INTO public.codigos_registro(code,role,expires_at)
VALUES ('offline-business-invite','negocio',now()+interval '1 day');
SET LOCAL ROLE authenticated;
SELECT testkit.set_claims('20000000-0000-4000-8000-000000000002','30000000-0000-4000-8000-000000000002');
WITH inserted AS (
  INSERT INTO public.usuarios(id_auth,email,role,account_status)
  VALUES (auth.uid(),'business@fixture.invalid','negocio','pending')
  RETURNING *
)
SELECT testkit.assert_true((SELECT role='negocio' AND account_status='pending' AND public_id LIKE 'NEG-%'
  FROM inserted), 'legacy business INSERT RETURNING * yields a pending profile');
SELECT testkit.expect_denied($q$UPDATE public.usuarios SET account_status='active' WHERE id_auth=auth.uid()$q$,
  'business owner cannot self activate');
SELECT testkit.expect_denied($q$UPDATE public.codigos_registro SET used_at=now() WHERE code='offline-business-invite'$q$,
  'business cannot directly consume an invitation');
RESET ROLE;
SET LOCAL ROLE service_role;
SELECT testkit.set_claims(NULL,NULL,'service_role');
UPDATE public.codigos_registro SET used_at=now(), used_by_user_id=(
  SELECT id FROM public.usuarios WHERE id_auth='20000000-0000-4000-8000-000000000002'
) WHERE code='offline-business-invite' AND used_at IS NULL AND revoked_at IS NULL;
UPDATE public.usuarios SET account_status='active' WHERE id_auth='20000000-0000-4000-8000-000000000002';
RESET ROLE;
SELECT testkit.assert_true((SELECT c.used_at IS NOT NULL AND u.role='negocio' AND u.account_status='active'
    FROM public.codigos_registro c JOIN public.usuarios u ON u.id=c.used_by_user_id
   WHERE c.code='offline-business-invite'), 'service authorization preserves the existing business completion flow');

UPDATE public.usuarios SET account_status='blocked' WHERE id_auth='20000000-0000-4000-8000-000000000002';
UPDATE public.usuarios SET account_status='active' WHERE id_auth='20000000-0000-4000-8000-000000000002';
SELECT testkit.assert_true((SELECT account_status='active' FROM public.usuarios
  WHERE id_auth='20000000-0000-4000-8000-000000000002'), 'operator recovery can intentionally restore access');

-- The older Android APK did not write an invitation receipt. This SQL test
-- preserves the resulting service-role UPDATE contract, not Edge authorization.
SET LOCAL ROLE authenticated;
SELECT testkit.set_claims('20000000-0000-4000-8000-000000000008','30000000-0000-4000-8000-000000000008');
INSERT INTO public.usuarios(id_auth,email,role,account_status)
VALUES (auth.uid(),'legacy-business@fixture.invalid','negocio','pending');
SELECT testkit.expect_denied($q$UPDATE public.usuarios SET account_status='active' WHERE id_auth=auth.uid()$q$,
  'legacy Android client still cannot write its own status');
RESET ROLE;
SET LOCAL ROLE service_role;
SELECT testkit.set_claims(NULL,NULL,'service_role');
UPDATE public.usuarios SET account_status='active' WHERE id_auth='20000000-0000-4000-8000-000000000008';
RESET ROLE;
SELECT testkit.assert_true(EXISTS(SELECT FROM public.usuarios u
  WHERE u.id_auth='20000000-0000-4000-8000-000000000008' AND u.role='negocio' AND u.account_status='active'
    AND NOT EXISTS (SELECT FROM public.codigos_registro c WHERE c.used_by_user_id=u.id)),
  'legacy Android business completion keeps its existing service-role write contract');

INSERT INTO public.usuarios(id_auth,email,role,account_status)
VALUES ('20000000-0000-4000-8000-000000000007','legacy@fixture.invalid','','pending');
SET LOCAL ROLE authenticated;
SELECT testkit.set_claims('20000000-0000-4000-8000-000000000007','30000000-0000-4000-8000-000000000007');
UPDATE public.usuarios SET role='cliente', account_status='active' WHERE id_auth=auth.uid();
SELECT testkit.assert_true((SELECT role='cliente' AND account_status='active' FROM public.usuarios
  WHERE id_auth=auth.uid()), 'legacy pending profile with no role can complete initial onboarding');
SELECT testkit.expect_denied($q$UPDATE public.usuarios SET role='negocio' WHERE id_auth=auth.uid()$q$,
  'initial role transition cannot be repeated');
RESET ROLE;

-- A session entry must belong to the same Auth user and remain active.
SET LOCAL ROLE authenticated;
SELECT testkit.set_claims('20000000-0000-4000-8000-000000000005','30000000-0000-4000-8000-000000000005');
SELECT testkit.assert_true(NOT public.is_current_session_valid(), 'revoked session remains unavailable');
SELECT testkit.expect_denied($q$
  INSERT INTO public.usuarios(id_auth,email,role,account_status) VALUES (auth.uid(),'revoked@fixture.invalid','cliente','active')
$q$, 'revoked session cannot register a user profile');
SELECT testkit.set_claims('20000000-0000-4000-8000-000000000006','30000000-0000-4000-8000-000000000006');
SELECT testkit.assert_true(NOT public.is_current_session_valid(), 'unregistered session remains unavailable');
SELECT testkit.expect_denied($q$
  INSERT INTO public.usuarios(id_auth,email,role,account_status) VALUES (auth.uid(),'unregistered@fixture.invalid','cliente','active')
$q$, 'unregistered session cannot register a user profile');
SELECT testkit.set_claims('20000000-0000-4000-8000-000000000006','30000000-0000-4000-8000-000000000001');
SELECT testkit.assert_true(NOT public.is_current_session_valid(), 'another user session id never satisfies ownership');

SELECT testkit.set_claims('20000000-0000-4000-8000-000000000001','30000000-0000-4000-8000-000000000001');
SELECT testkit.assert_true((SELECT count(*)=1 FROM public.user_session_devices), 'own registered device remains readable');
SELECT testkit.expect_denied($q$UPDATE public.user_session_devices SET label='tamper' WHERE user_id=auth.uid()$q$,
  'old DEV label policy cannot keep client write access');
SELECT testkit.expect_denied($q$
  INSERT INTO public.user_session_devices(user_id,session_id,device_id)
  VALUES (auth.uid(),'30000000-0000-4000-8000-000000000010','fake-device')
$q$, 'client cannot create device registry entries');
SELECT testkit.expect_denied($q$DELETE FROM public.user_session_devices WHERE user_id=auth.uid()$q$,
  'client cannot delete device registry entries');
SELECT testkit.expect_denied($q$SELECT public.prune_user_session_devices(auth.uid())$q$,
  'authenticated caller cannot run privileged retention');
RESET ROLE;

SET LOCAL ROLE anon;
SELECT testkit.set_claims(NULL,NULL,'anon');
SELECT testkit.expect_denied($q$SELECT public.prune_user_session_devices(NULL::uuid)$q$,
  'anonymous caller cannot run global retention');
SELECT testkit.expect_denied($q$
  INSERT INTO public.usuarios(id_auth,email,role,account_status)
  VALUES ('20000000-0000-4000-8000-000000000006','unregistered@fixture.invalid','cliente','active')
$q$, 'anonymous caller cannot register profile');
RESET ROLE;

INSERT INTO public.user_session_devices(user_id,session_id,device_id,created_at,last_seen_at) VALUES
  ('20000000-0000-4000-8000-000000000001','30000000-0000-4000-8000-000000000011','fixture-stale-client',now()-interval '61 days',now()-interval '61 days'),
  ('20000000-0000-4000-8000-000000000002','30000000-0000-4000-8000-000000000012','fixture-stale-business',now()-interval '61 days',now()-interval '61 days');
SET LOCAL ROLE service_role;
SELECT testkit.set_claims(NULL,NULL,'service_role');
UPDATE public.user_session_devices SET label='registered-device' WHERE session_id='30000000-0000-4000-8000-000000000001';
SELECT testkit.assert_true(public.prune_user_session_devices('20000000-0000-4000-8000-000000000001')=1,
  'service_role retention removes only one eligible old row in the requested scope');
RESET ROLE;
SELECT testkit.assert_true(EXISTS(SELECT FROM public.user_session_devices WHERE session_id='30000000-0000-4000-8000-000000000001'
  AND label='registered-device') AND EXISTS(SELECT FROM public.user_session_devices WHERE session_id='30000000-0000-4000-8000-000000000012')
  AND NOT EXISTS(SELECT FROM public.user_session_devices WHERE session_id='30000000-0000-4000-8000-000000000011'),
  'legitimate service device maintenance preserves current and out-of-scope sessions');

-- These fixture-only functions compare the same protected operation under
-- different connection identities. They roll back with the assertions below.
CREATE FUNCTION testkit.assert_sql_identity(label text, expected text[])
RETURNS text LANGUAGE plpgsql AS $$
DECLARE observed text[] := ARRAY[session_user::text, current_user::text, current_setting('role', true)];
BEGIN
  PERFORM testkit.assert_true(observed = expected, label || ' SQL identity');
  RETURN format('%s | session_user=%s current_user=%s role=%s', label, observed[1], observed[2], observed[3]);
END $$;

CREATE FUNCTION testkit.definer_sql_identity(label text, expected text[])
RETURNS text LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  SELECT testkit.assert_sql_identity(label, expected);
$$;

CREATE FUNCTION testkit.definer_assign_role(profile_auth_id uuid, next_role text)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  UPDATE public.usuarios SET role=next_role WHERE id_auth=profile_auth_id;
$$;

REVOKE EXECUTE ON FUNCTION testkit.definer_sql_identity(text,text[]) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION testkit.definer_assign_role(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION testkit.definer_sql_identity(text,text[]) TO authenticated,supabase_auth_admin;
GRANT EXECUTE ON FUNCTION testkit.definer_assign_role(uuid,text) TO authenticated,supabase_auth_admin;

SET LOCAL SESSION AUTHORIZATION authenticator;
SET LOCAL ROLE authenticated;
SELECT testkit.set_claims('20000000-0000-4000-8000-000000000001','30000000-0000-4000-8000-000000000001');
SELECT testkit.assert_sql_identity('PostgREST user',ARRAY['authenticator','authenticated','authenticated']);
SELECT testkit.definer_sql_identity('PostgREST user in definer',ARRAY['authenticator','postgres','authenticated']);
UPDATE public.usuarios SET nombre='PostgREST profile edit' WHERE id_auth=auth.uid();
SELECT testkit.assert_true((SELECT nombre='PostgREST profile edit' FROM public.usuarios WHERE id_auth=auth.uid()),
  'PostgREST user can edit an ordinary profile field');
SELECT testkit.expect_denied($q$
  SELECT testkit.definer_assign_role(auth.uid(),'admin');
$q$, 'owner execution inside a definer cannot assign roles on behalf of a PostgREST user');

SELECT testkit.set_claims('20000000-0000-4000-8000-000000000003','30000000-0000-4000-8000-000000000003');
SELECT testkit.assert_true(public.is_admin(), 'PostgREST JWT belongs to an existing app admin');
SELECT testkit.expect_denied($q$
  SELECT testkit.definer_assign_role('20000000-0000-4000-8000-000000000001','admin');
$q$, 'app admin remains an authenticated SQL caller even inside a definer');

-- Exercise the SQL role as well as the simulated JWT metadata. A claim does
-- not promote a connection in the absence of the actual PostgreSQL identity.
SELECT testkit.set_claims('20000000-0000-4000-8000-000000000003','30000000-0000-4000-8000-000000000003','service_role');
SELECT testkit.expect_denied($q$
  UPDATE public.usuarios SET role='admin' WHERE id_auth='20000000-0000-4000-8000-000000000001';
$q$, 'a request claim cannot substitute for the service SQL role');
SELECT testkit.expect_denied($q$
  SELECT testkit.definer_assign_role('20000000-0000-4000-8000-000000000001','admin');
$q$, 'request metadata cannot make an authenticated connection trusted');

RESET ROLE;
SET LOCAL ROLE service_role;
SELECT testkit.set_claims(NULL,NULL,'service_role');
SELECT testkit.assert_sql_identity('Edge service through PostgREST',ARRAY['authenticator','service_role','service_role']);
UPDATE public.usuarios SET account_status='pending'
WHERE id_auth='20000000-0000-4000-8000-000000000002';
UPDATE public.usuarios SET account_status='active'
WHERE id_auth='20000000-0000-4000-8000-000000000002';
SELECT testkit.assert_true((SELECT account_status='active' FROM public.usuarios
  WHERE id_auth='20000000-0000-4000-8000-000000000002'), 'Edge service reaches protected status through its SQL role');
RESET ROLE;
SET LOCAL SESSION AUTHORIZATION DEFAULT;

SET LOCAL SESSION AUTHORIZATION supabase_auth_admin;
SELECT testkit.set_claims(NULL,NULL,'supabase_auth_admin');
SELECT testkit.assert_sql_identity('Auth database connection',ARRAY['supabase_auth_admin','supabase_auth_admin','none']);
SELECT testkit.definer_sql_identity('Auth connection in definer',ARRAY['supabase_auth_admin','postgres','none']);
UPDATE auth.users SET email='auth-connection-client@fixture.invalid',
  raw_user_meta_data='{"role":"admin","nombre":"Auth connection update"}'::jsonb
WHERE id='20000000-0000-4000-8000-000000000001';
-- The authorized connection can execute an operator-owned definer helper, but
-- the Auth sync trigger itself must always ignore client role metadata.
SELECT testkit.definer_assign_role('20000000-0000-4000-8000-000000000004','dev');
SET LOCAL SESSION AUTHORIZATION DEFAULT;
SELECT testkit.assert_true((SELECT role='cliente' AND email='auth-connection-client@fixture.invalid'
  AND nombre='Auth connection update' FROM public.usuarios
  WHERE id_auth='20000000-0000-4000-8000-000000000001'), 'Auth sync preserves role on the real connection shape');
SELECT testkit.assert_true((SELECT role='dev' FROM public.usuarios
  WHERE id_auth='20000000-0000-4000-8000-000000000004'), 'trusted Auth connection can run a trusted synthetic definer');

SELECT testkit.set_claims(NULL,NULL,'postgres');
SELECT testkit.assert_sql_identity('Manual PostgreSQL operator',ARRAY['postgres','postgres','none']);
UPDATE public.usuarios SET role='admin' WHERE id_auth='20000000-0000-4000-8000-000000000004';
SELECT testkit.assert_true((SELECT role='admin' FROM public.usuarios
  WHERE id_auth='20000000-0000-4000-8000-000000000004'), 'manual trusted SQL operator retains role assignment');

\ir registration-flow.test.sql

ROLLBACK;
