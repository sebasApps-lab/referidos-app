-- Synthetic SQL projections of the legacy PWA and Android registration order.
-- Included from authority.test.sql inside its disposable fixture transaction.

SET LOCAL SESSION AUTHORIZATION supabase_auth_admin;
INSERT INTO auth.users(id,email,email_confirmed_at,raw_app_meta_data,raw_user_meta_data,encrypted_password)
VALUES
  ('20000000-0000-4000-8000-000000000021','pwa-oauth@fixture.invalid',now(),'{"provider":"google"}','{"role":"admin"}',NULL),
  ('20000000-0000-4000-8000-000000000022','android-email@fixture.invalid',NULL,'{"provider":"email"}','{"role":"admin"}','offline-password-placeholder');
SET LOCAL SESSION AUTHORIZATION DEFAULT;
SELECT testkit.assert_true(NOT EXISTS (SELECT FROM public.usuarios WHERE id_auth IN (
  '20000000-0000-4000-8000-000000000021','20000000-0000-4000-8000-000000000022'
)), 'Auth signup alone does not create a profile or assign an application role');

SET LOCAL SESSION AUTHORIZATION authenticator;
SET LOCAL ROLE authenticated;
SELECT testkit.set_claims('20000000-0000-4000-8000-000000000021','30000000-0000-4000-8000-000000000021');
SELECT testkit.assert_true(NOT public.is_current_session_valid(), 'PWA Auth identity alone has no registered device');
SELECT testkit.expect_denied($q$
  INSERT INTO public.usuarios(id_auth,email,role,account_status)
  VALUES (auth.uid(),'pwa-oauth@fixture.invalid','cliente','active');
$q$, 'PWA profile insert requires the device registration step first');
RESET ROLE;
SET LOCAL SESSION AUTHORIZATION DEFAULT;

SET LOCAL SESSION AUTHORIZATION supabase_auth_admin;
UPDATE auth.users SET email_confirmed_at=now() WHERE id='20000000-0000-4000-8000-000000000022';
SET LOCAL SESSION AUTHORIZATION DEFAULT;

SET LOCAL SESSION AUTHORIZATION authenticator;
SET LOCAL ROLE service_role;
SELECT testkit.set_claims(NULL,NULL,'service_role');
-- Project only the trusted Edge device-registry write. Auth checks at the
-- HTTP boundary are outside this PostgreSQL test.
INSERT INTO public.user_session_devices(user_id,session_id,device_id,platform)
VALUES
  ('20000000-0000-4000-8000-000000000021','30000000-0000-4000-8000-000000000021','fixture-pwa-onboarding','web'),
  ('20000000-0000-4000-8000-000000000022','30000000-0000-4000-8000-000000000022','fixture-android-onboarding','android')
ON CONFLICT (user_id,session_id) DO UPDATE SET last_seen_at=now();
RESET ROLE;
SET LOCAL ROLE authenticated;

SELECT testkit.set_claims('20000000-0000-4000-8000-000000000021','30000000-0000-4000-8000-000000000021');
SELECT testkit.assert_true(public.is_current_session_valid(), 'PWA reuses the exact newly registered session');
WITH inserted AS (
  INSERT INTO public.usuarios(id_auth,email,nombre,role,account_status)
  VALUES (auth.uid(),'pwa-oauth@fixture.invalid','PWA client','cliente','active')
  RETURNING *
)
SELECT testkit.assert_true((SELECT role='cliente' AND account_status='active' AND email_verificado FROM inserted),
  'PWA can register a Google OAuth profile with the existing INSERT RETURNING contract');

SELECT testkit.set_claims('20000000-0000-4000-8000-000000000022','30000000-0000-4000-8000-000000000022');
SELECT testkit.assert_true(public.is_current_session_valid(), 'Android reuses the exact newly registered session');
SELECT testkit.assert_true(NOT EXISTS (SELECT FROM public.usuarios
  WHERE id_auth='20000000-0000-4000-8000-000000000021'), 'ordinary registered users cannot read the other platform profile');
-- The Android role selector uses INSERT without a response projection and
-- then refreshes the profile through its normal bootstrap read.
INSERT INTO public.usuarios(id_auth,email,nombre,role,account_status)
VALUES (auth.uid(),'android-email@fixture.invalid','Android client','cliente','active');
SELECT testkit.assert_true((SELECT role='cliente' AND account_status='active' AND email_verificado
  AND tenant_id='10000000-0000-4000-8000-000000000001'
  FROM public.usuarios WHERE id_auth=auth.uid()), 'Android can insert then read its own profile after email confirmation');

RESET ROLE;
SET LOCAL SESSION AUTHORIZATION DEFAULT;
