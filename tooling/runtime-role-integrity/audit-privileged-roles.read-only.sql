-- Ejecutar sólo en el runtime autorizado. El SELECT devuelve únicamente cantidades.
-- En la API de consulta read-only de Supabase, enviar únicamente el WITH/SELECT.
begin transaction read only;

with scope as (
  select p.role as exact_role, lower(btrim(p.role)) as normalized_role,
         p.account_status, t.id is not null as tenant_exists,
         coalesce(t.status = 'active', false) as tenant_active,
         a.id is not null as linked, a.deleted_at is not null as auth_deleted,
         coalesce(a.banned_until > now(), false) as auth_banned,
         a.email_confirmed_at is not null as auth_confirmed,
         p.email_verificado as profile_verified,
         lower(btrim(p.email)) is distinct from lower(btrim(a.email)) as email_mismatch
  from public.usuarios p
  left join auth.users a on p.id_auth = a.id
  left join public.tenants t on p.tenant_id = t.id
  where lower(btrim(p.role)) not in ('cliente', 'negocio')
), counts as (
  select case when normalized_role in ('admin', 'soporte', 'support', 'dev', 'empleado')
              then normalized_role else 'otro' end as role_bucket,
         count(*) as profiles,
         count(*) filter (where exact_role = normalized_role) as exact,
         count(*) filter (where account_status = 'active') as active,
         count(*) filter (where account_status is distinct from 'active') as not_active,
         count(*) filter (where not linked) as missing_auth_user,
         count(*) filter (where linked and (auth_deleted or auth_banned)) as auth_deleted_or_banned,
         count(*) filter (where linked and not auth_deleted and not auth_banned) as linked_not_deleted_or_banned,
         count(*) filter (where not tenant_exists or not tenant_active) as invalid_or_inactive_tenant,
         count(*) filter (where linked and email_mismatch) as email_mismatch,
         count(*) filter (where linked and profile_verified = true and not auth_confirmed)
           as profile_verified_without_auth_confirmation,
         count(*) filter (where linked and profile_verified is distinct from true and auth_confirmed)
           as auth_confirmed_without_profile_flag
  from scope
  group by 1
)
select current_setting('transaction_read_only') as ro,
       (select count(*) from scope where exact_role = 'admin') as exact_admin_rows,
       (select count(*) from scope
        where exact_role = 'admin' and linked and not auth_deleted and not auth_banned
          and tenant_exists and tenant_active) as admin_linked_and_tenant_active,
       coalesce((select jsonb_agg(to_jsonb(c) order by role_bucket) from counts c), '[]'::jsonb) as counts;

rollback;
