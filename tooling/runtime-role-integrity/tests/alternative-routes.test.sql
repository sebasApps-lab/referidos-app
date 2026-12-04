\set ON_ERROR_STOP on

begin;

select testkit.assert_true(not exists (
  select 1 from unnest(array[
    'versioning_promote_release(text,text,text,text,text,text)',
    'versioning_request_deploy(text,text,text,text,text,jsonb)',
    'versioning_approve_deploy_request(uuid,text,boolean,text)',
    'versioning_reject_deploy_request(uuid,text,text)',
    'versioning_execute_deploy_request(uuid,text,text,text,text,jsonb)',
    'versioning_finalize_deploy_request(uuid,text,text,text,text,jsonb)'
  ]) as rpc(signature)
  where has_function_privilege('anon','public.' || signature,'EXECUTE')
     or not has_function_privilege('authenticated','public.' || signature,'EXECUTE')
     or not has_function_privilege('service_role','public.' || signature,'EXECUTE')
), 'versioning ACL restricts anonymous users and preserves signed callers');
select testkit.assert_true(not exists (
  select 1 from unnest(array[
    'support_macros_trigger_cold_dispatch()', 'ops_sync_trigger_cold_dispatch()',
    'support_resolve_cached_app_channel(text)', 'support_resolve_cached_app_channel(text,text)'
  ]) as rpc(signature)
  where has_function_privilege('anon','public.' || signature,'EXECUTE')
     or has_function_privilege('authenticated','public.' || signature,'EXECUTE')
     or not has_function_privilege('service_role','public.' || signature,'EXECUTE')
), 'public cache resolution and scheduled dispatch RPCs keep their server boundary');

insert into public.support_apps(tenant_id,app_key,app_code,aliases,is_active,purge_after) values
  ('10000000-0000-4000-8000-000000000001','public_partner','partner-web','{partner}',true,null),
  ('10000000-0000-4000-8000-000000000001','expired_app','expired-app','{old-app}',false,now()-interval '1 day'),
  ('10000000-0000-4000-8000-000000000002','foreign_app','foreign-app','{cross-tenant}',true,null);
set role service_role;
select testkit.assert_true(public.support_resolve_cached_app_channel('partner')='public_partner',
  'the read-only catalog resolves a registered app alias');
select testkit.assert_true(
  public.support_resolve_cached_app_channel('old-app')='prelaunch_web'
  and public.support_resolve_cached_app_channel('cross-tenant')='prelaunch_web'
  and public.support_resolve_cached_app_channel(null)='prelaunch_web',
  'expired and other-tenant aliases fall back to the public default');
select testkit.assert_true(exists (select 1 from public.support_apps where app_key='expired_app'),
  'cache resolution does not delete an expired row');
select testkit.assert_true(
  public.support_resolve_cached_app_channel('partner','referidos_app')='public_partner'
  and public.support_resolve_cached_app_channel('old-app','referidos_app')='referidos_app'
  and public.support_resolve_cached_app_channel('cross-tenant','prelaunch_web')='prelaunch_web',
  'ticket lookups retain aliases and select the caller-specific fallback on an empty result');
select testkit.assert_true(
  (select app_key='referidos_app' and app_code='referidos-pwa' and is_active and purge_after is null
     from public.support_resolve_app_identity('old-app','referidos_app')),
  'legacy registry callers keep the response contract and never resolve an expired row');
select testkit.assert_true(exists (select 1 from public.support_apps where app_key='expired_app'),
  'both registry routes leave the physical row intact when invoked by Edge service');
select testkit.assert_true(
  public.support_macros_trigger_cold_dispatch()=1 and public.ops_sync_trigger_cold_dispatch()=1,
  'the simulated schedulers still execute as machine roles');
reset role;

insert into auth.users(id,email) values ('90000000-0000-4000-8000-000000000001','versioning@fixture.invalid');
insert into public.usuarios(id_auth,email,role,account_status,must_change_password)
values ('90000000-0000-4000-8000-000000000001','versioning@fixture.invalid','admin','active',true);
insert into public.user_session_devices(user_id,session_id,device_id)
values ('90000000-0000-4000-8000-000000000001','90000000-0000-4000-8000-000000000002','fixture-versioning-device');

update public.tenants set created_at = now()-interval '1 day'
where id='10000000-0000-4000-8000-000000000001';
insert into public.version_products(tenant_id,product_key,name)
values ('10000000-0000-4000-8000-000000000001','fixture_runtime_role','Fixture Runtime Role');
insert into public.version_releases(tenant_id,product_id,env_id,semver_major,semver_minor,semver_patch,source_commit_sha)
select p.tenant_id,p.id,e.id,1,0,0,'fixture-reference'
from public.version_products p join public.version_environments e on e.tenant_id=p.tenant_id
where p.product_key='fixture_runtime_role' and e.env_key='dev';

set session authorization authenticator;
set role authenticated;
select testkit.set_claims('90000000-0000-4000-8000-000000000001','90000000-0000-4000-8000-000000000002');
do $$
begin
  perform public.versioning_promote_release('fixture_runtime_role','dev','staging','1.0.0','fixture-admin',null);
  raise exception 'versioning accepted an admin with pending rotation';
exception when insufficient_privilege then
  null;
end
$$;
reset role;
reset session authorization;

select password_rotation_version as fixture_rotation_version from public.usuarios
where id_auth='90000000-0000-4000-8000-000000000001' \gset
set session authorization authenticator;
set role service_role;
select testkit.assert_true(public.runtime_confirm_password_rotation(
   '90000000-0000-4000-8000-000000000001', :'fixture_rotation_version'), 'rotation confirmation from service');
reset role;
set role authenticated;
select testkit.assert_true(
  public.versioning_promote_release('fixture_runtime_role','dev','staging','1.0.0','fixture-admin',null) is not null,
  'an active signed admin can operate after rotation');
reset role;
set role service_role;
select set_config('request.jwt.claims','{}',true);
select public.versioning_request_deploy(
  'fixture_runtime_role','staging','1.0.0','fixture-requester',null,'{}') as fixture_request \gset
select public.versioning_approve_deploy_request(:'fixture_request','fixture-approver',false,null);
select public.versioning_execute_deploy_request(:'fixture_request','fixture-worker','started','fixture-deployment',null,'{}');
select public.versioning_finalize_deploy_request(:'fixture_request','fixture-callback','success','fixture-deployment',null,'{}');
reset role;
reset session authorization;
select testkit.assert_true(exists (
  select 1 from public.version_deploy_requests
  where id=:'fixture_request' and status='executed' and deployment_status='success'
), 'machine and callback preserve the existing versioning flow on a synthetic request');

rollback;

begin read only;
set role service_role;
select testkit.assert_true(
  public.support_resolve_cached_app_channel('unknown','android_app')='android_app',
  'ticket registry resolution works inside a read-only transaction');
reset role;
rollback;
