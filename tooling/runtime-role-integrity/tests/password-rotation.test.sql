\set ON_ERROR_STOP on

begin;
insert into auth.users(id,email,encrypted_password)
values ('60000000-0000-4000-8000-000000000001','rotation@fixture.invalid','fixture-temporary');
insert into public.user_session_devices(user_id,session_id,device_id)
values ('60000000-0000-4000-8000-000000000001','60000000-0000-4000-8000-000000000002','fixture-rotation');

set session authorization authenticator;
set role service_role;
insert into public.usuarios(id_auth,email,role,account_status,must_change_password)
values ('60000000-0000-4000-8000-000000000001','rotation@fixture.invalid','soporte','active',true);
reset role;
set role authenticated;
select testkit.set_claims('60000000-0000-4000-8000-000000000001','60000000-0000-4000-8000-000000000002');
select testkit.expect_denied($q$
  update public.usuarios set must_change_password=false where id_auth=auth.uid()
$q$, 'staff cannot clear rotation by updating the profile');
select testkit.expect_denied($q$
  update public.usuarios set password_rotation_version=gen_random_uuid() where id_auth=auth.uid()
$q$, 'staff cannot change its rotation version');
select testkit.expect_denied($q$
  select public.runtime_confirm_password_rotation(auth.uid(),'00000000-0000-0000-0000-000000000000')
$q$, 'staff cannot call the server confirmation');
select testkit.assert_true(not public.is_support(), 'staff role helper denies pending rotation');
select testkit.assert_true(not exists(select 1 from public.support_agent_profiles),
  'direct PostgREST does not bypass the rotation requirement');
select testkit.assert_true(public.obs_is_support() and not exists(select 1 from public.obs_policy_rules),
  'observability policies that still check the stored role obey the rotation requirement');
select testkit.expect_denied($q$select * from public.ops_sync_runtime_config$q$,
  'a staff token cannot read dispatcher configuration');
select testkit.expect_denied($q$
  select public.ops_sync_upsert_runtime_config('', '', true, '')
$q$, 'staff cannot invoke the machine configuration definer');
select testkit.expect_denied($q$select public.support_apps_prune_expired(null)$q$,
  'staff cannot invoke protected support retention');
select testkit.expect_denied($q$select public.support_cleanup()$q$,
  'staff cannot invoke maintenance through a definer');
select testkit.assert_true(not exists (
    select 1 from (values ('support_cleanup()'),
      ('obs_upsert_issue(uuid,text,text,text,timestamptz,text)'),
      ('obs_upsert_error_catalog(uuid,text,uuid,text,text,text,jsonb,timestamptz)')) as apis(signature)
    where has_function_privilege('anon', 'public.' || signature, 'EXECUTE')
       or has_function_privilege('authenticated', 'public.' || signature, 'EXECUTE')
       or not has_function_privilege('service_role', 'public.' || signature, 'EXECUTE')
  ), 'both client roles lose the machine RPCs and service_role retains them');
reset role;
reset session authorization;

set session authorization supabase_auth_admin;
update auth.users set encrypted_password='fixture-rehashed-on-login'
where id='60000000-0000-4000-8000-000000000001';
update auth.users set encrypted_password='fixture-credential-write',recovery_token=''
where id='60000000-0000-4000-8000-000000000001';
reset session authorization;
select testkit.assert_true((select must_change_password from public.usuarios
  where id_auth='60000000-0000-4000-8000-000000000001'),
  'Auth storage changes alone never confirm the application obligation');

update public.usuarios set must_change_password=true
where id_auth='60000000-0000-4000-8000-000000000001';
select password_rotation_version as rotation_version from public.usuarios
where id_auth='60000000-0000-4000-8000-000000000001' \gset

set session authorization authenticator;
set role service_role;
select testkit.assert_true(not public.runtime_confirm_password_rotation(
  '60000000-0000-4000-8000-000000000001','00000000-0000-0000-0000-000000000000'),
  'the new obligation rejects confirmation for the previous version');
select testkit.assert_true(not public.runtime_confirm_password_rotation(
  '60000000-0000-4000-8000-000000000099', :'rotation_version'),
  'confirmation cannot unlock another profile');
savepoint complete;
select testkit.assert_true(public.runtime_confirm_password_rotation(
  '60000000-0000-4000-8000-000000000001', :'rotation_version'),
  'server can confirm the current version after successful Auth');
rollback to savepoint complete;
select testkit.assert_true((select must_change_password from public.usuarios
  where id_auth='60000000-0000-4000-8000-000000000001'),
  'aborted confirmation preserves the requirement');
select testkit.assert_true(public.runtime_confirm_password_rotation(
  '60000000-0000-4000-8000-000000000001', :'rotation_version'),
  'server can complete the current version');
select testkit.assert_true(public.runtime_confirm_password_rotation(
  '60000000-0000-4000-8000-000000000001', :'rotation_version'),
  'server can repeat confirmation after an uncertain response');
reset role;
set role authenticated;
select testkit.set_claims('60000000-0000-4000-8000-000000000001','60000000-0000-4000-8000-000000000002');
update public.usuarios set must_change_password=false,has_password=true where id_auth=auth.uid();
select testkit.assert_true((select not must_change_password and has_password and role='soporte'
  from public.usuarios where id_auth=auth.uid()),
  'historical PWA no-op is accepted after the server confirms the rotation');
select testkit.assert_true(public.is_support(), 'active session can use support after rotation');
select testkit.assert_true(exists(select 1 from public.support_agent_profiles),
  'direct PostgREST restores authorized access after rotation');
select testkit.assert_true(exists(select 1 from public.obs_policy_rules),
  'an authorized support user can read the observability policy after rotation');
reset role;
reset session authorization;

insert into public.user_session_devices(user_id,session_id,device_id,created_at,last_seen_at,revoked_at)
values ('60000000-0000-4000-8000-000000000001','60000000-0000-4000-8000-000000000003',
        'fixture-revoked',now()-interval '70 days',now()-interval '69 days',now()-interval '68 days');
set role service_role;
select testkit.assert_true(public.prune_user_session_devices('60000000-0000-4000-8000-000000000001')=0,
  'retention preserves the old revocation marker');
reset role;
select testkit.assert_true(exists(select 1 from public.user_session_devices
  where session_id='60000000-0000-4000-8000-000000000003' and revoked_at is not null),
  'the revoked session cannot lose its marker through ordinary retention');
insert into public.support_apps(tenant_id,is_active,purge_after)
values ('10000000-0000-4000-8000-000000000001',false,now()-interval '1 day');
set role service_role;
select testkit.assert_true(public.support_apps_prune_expired(null)=1,
  'server support cleanup continues to work');
select testkit.assert_true(public.ops_sync_upsert_runtime_config('', '', true, ''),
  'the machine configuration contract stays executable by service_role');
reset role;
rollback;
