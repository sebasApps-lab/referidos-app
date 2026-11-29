# Diagnóstico temporal del rol de OPS

`ops-telemetry-admin-proxy` admite la acción `diagnose_ops_service_role` cuando el runtime tiene `SUPPORT_OPS_ROLE_DIAGNOSTIC_ENABLED=true`. La acción exige el JWT y el perfil `admin` del mismo runtime. Identifica el entorno por `SUPABASE_URL` y acepta como destino la URL canónica de Referidos OPS.

La comprobación usa el mismo cliente `opsAdmin` que lee la DLQ. Hace un `HEAD` sobre `public.support_apps.id`, con límite de una fila, cinco segundos de plazo y redirecciones rechazadas. La respuesta indica únicamente el entorno, el resultado y si se confirmaron privilegios de servicio. La clave sigue dentro del proxy y sólo se usa contra el destino OPS comprobado.

## Evidencia inicial de OPS

El 29 de noviembre de 2026, el MCP de solo lectura confirmó que `public.support_apps` es una tabla ordinaria con RLS desactivada. `service_role` tiene `SELECT` efectivo sobre `id`. `PUBLIC` carece de `SELECT` sobre la tabla y la columna, y `anon`, `authenticated` y `authenticator` carecen de `SELECT` efectivo sobre `id`. El catálogo no mostró otros roles de API en la pertenencia de `authenticator`.

Antes de cada ventana autorizada, ejecuta la siguiente consulta en **Referidos OPS** mediante el MCP de solo lectura o en el SQL Editor. Debe devolver una fila con `relation_kind = r`, `rls_enabled = false`, ambos campos `public_* = false`, `id_select = true` y `schema_usage = true` para `service_role`, e `id_select = false` para cada otro rol listado. Si cambia el recurso, los roles o los permisos, detén la comprobación.

```sql
BEGIN READ ONLY;

with candidate as (
  select c.oid, c.relkind, c.relrowsecurity, c.relacl, c.relowner, c.relnamespace, a.attnum, a.attacl
  from pg_class c
  join pg_attribute a on a.attrelid=c.oid and a.attname='id' and not a.attisdropped
  where c.oid=to_regclass('public.support_apps')
), api_roles as (
  select r.rolname, r.oid from pg_roles r
  where r.rolname in ('authenticator','anon','authenticated','service_role')
    or pg_has_role('authenticator', r.oid, 'MEMBER')
)
select
  current_setting('transaction_read_only') as transaction_read_only,
  relkind::text as relation_kind, relrowsecurity as rls_enabled,
  exists(select 1 from aclexplode(coalesce(relacl,acldefault('r',relowner))) x
    where grantee=0 and privilege_type='SELECT') as public_table_select,
  exists(select 1 from aclexplode(attacl) x where grantee=0 and privilege_type='SELECT') as public_id_select,
  (select jsonb_object_agg(r.rolname, jsonb_build_object(
     'id_select',has_column_privilege(r.oid,candidate.oid,candidate.attnum,'SELECT'),
     'schema_usage',has_schema_privilege(r.oid,candidate.relnamespace,'USAGE')
  )) from api_roles r) as api_roles
from candidate;

ROLLBACK;
```

La consulta revisa los permisos de tabla y columna, incluida la herencia entre roles. Un `HEAD` autorizado demuestra privilegios de servicio mientras se mantenga esa ACL. Repite la consulta al terminar y descarta la confirmación si cambió la ACL durante la ventana.

## Ejecución y retiro tras autorización

1. Confirma el bundle activo actual para poder restaurarlo. Habilita el diagnóstico sólo en el runtime aprobado y conserva `verify_jwt`. Los proyectos son DEV `btvrtxdizqsqrzdsgvsj`, STAGING `iegjfeaadayfvqockwov` y PROD `ztcsrfwvjgqnmhnlpeye`.
2. Con una sesión admin existente del runtime, invoca `ops-telemetry-admin-proxy` mediante POST con el cuerpo `{"action":"diagnose_ops_service_role"}`. Comprueba que el entorno devuelto coincida con el seleccionado y registra el estado. Con una sesión de perfil no admin, la acción debe denegarse.
3. Una respuesta `{"environment":"dev","ok":true,"service_role_confirmed":true}` confirma los privilegios de DEV con el preflight vigente. El resultado aplica a un solo entorno. `ops_privilege_unconfirmed` admite varias causas, entre ellas credencial inadecuada, error de red o tabla ausente de la caché de esquema. Guarda el estado para la revisión. El código evita publicar el error original.
4. Tras capturar evidencia del runtime, elimina la variable de habilitación o configúrala a `false`. Confirma desde la misma sesión admin que la acción responde `unsupported_action` y que el resumen y el detalle de DLQ siguen accesibles. Quita después el código temporal con una revisión aprobada o restaura el bundle guardado del proxy.

La invocación en los tres runtimes y el cierre del diagnóstico quedan pendientes de la ventana autorizada. Un resultado inconcluso mantiene la decisión de aplicar `000046` en NO-GO.

## Pruebas locales

Desde este worktree, ejecuta la suite con Deno. Los fixtures sustituyen el acceso a Supabase y usan claves ficticias.

```powershell
node ../../node_modules/deno/bin.cjs test --no-config --no-lock --no-remote --no-npm --no-prompt `
  --allow-read=apps/referidos-app/supabase/functions/ops-telemetry-admin-proxy/index.ts `
  --import-map=tooling/versioning/ops-role-diagnostic-integration/imports.json `
  --allow-env=SUPABASE_URL,SUPPORT_OPS_URL,SUPPORT_OPS_SECRET_KEY,SUPPORT_OPS_ROLE_DIAGNOSTIC_ENABLED `
  tooling/versioning/ops-role-diagnostic-integration/handler_test.ts
```
