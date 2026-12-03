\set ON_ERROR_STOP on

begin;
insert into auth.users(id,email,encrypted_password)
values ('60000000-0000-4000-8000-000000000001','rotation@fixture.invalid','fixture-initial-hash');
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
  update public.usuarios set must_change_password=null where id_auth=auth.uid()
$q$, 'staff cannot clear rotation through NULL');
reset role;
reset session authorization;

set session authorization supabase_auth_admin;
update auth.users set encrypted_password='fixture-rehashed-on-login'
where id='60000000-0000-4000-8000-000000000001';
update auth.users set recovery_token='fixture-recovery'
where id='60000000-0000-4000-8000-000000000001';
reset session authorization;
select testkit.assert_true((select must_change_password from public.usuarios
  where id_auth='60000000-0000-4000-8000-000000000001'),
  'separate login rehash and recovery token writes do not clear rotation');

set session authorization supabase_auth_admin;
update auth.users set encrypted_password=encrypted_password,recovery_token=''
where id='60000000-0000-4000-8000-000000000001';
reset session authorization;
select testkit.assert_true((select must_change_password from public.usuarios
  where id_auth='60000000-0000-4000-8000-000000000001'),
  'no-op password write does not clear rotation');

set session authorization supabase_auth_admin;
update auth.users set encrypted_password='',recovery_token=''
where id='60000000-0000-4000-8000-000000000001';
reset session authorization;
select testkit.assert_true((select must_change_password from public.usuarios
  where id_auth='60000000-0000-4000-8000-000000000001'),
  'removing the credential does not fulfill rotation');

savepoint apply_rotation;
set session authorization supabase_auth_admin;
update auth.users set encrypted_password='fixture-user-changed-hash',recovery_token=''
where id='60000000-0000-4000-8000-000000000001';
reset session authorization;
select testkit.assert_true((select not must_change_password and has_password and role='soporte'
  from public.usuarios where id_auth='60000000-0000-4000-8000-000000000001'),
  'trusted Auth change synchronizes staff without changing role');
rollback to savepoint apply_rotation;
select testkit.assert_true((select must_change_password from public.usuarios
  where id_auth='60000000-0000-4000-8000-000000000001'),
  'aborted Auth write leaves the rotation requirement in place');

set session authorization supabase_auth_admin;
update auth.users set encrypted_password='fixture-user-changed-hash',recovery_token=''
where id='60000000-0000-4000-8000-000000000001';
reset session authorization;
set session authorization authenticator;
set role authenticated;
select testkit.set_claims('60000000-0000-4000-8000-000000000001','60000000-0000-4000-8000-000000000002');
update public.usuarios set must_change_password=false,has_password=true where id_auth=auth.uid();
select testkit.assert_true((select not must_change_password and has_password
  from public.usuarios where id_auth=auth.uid()),
  'historical PWA mirror write is accepted after Auth confirmed the update');
reset role;
reset session authorization;
rollback;
