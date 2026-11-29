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

## Configuración JWT verificada

El 29 de noviembre de 2026, Supabase DEV reportó `ops-telemetry-admin-proxy` activo en versión 1, con `verify_jwt = true` y sin import map. En el commit `53022ea`, el archivo de configuración carecía de un bloque para ese proxy. Los valores `false` correspondían a otras funciones, entre ellas `ops-telemetry-sync-dispatch`. La configuración ahora declara `true` explícitamente para el proxy. La verificación JWT de la plataforma y la comprobación del perfil admin del handler son controles separados. La opción `--no-verify-jwt` prevalece sobre el archivo. [Configuración JWT de Supabase](https://supabase.com/docs/guides/local-development/cli/config#functionsfunction_nameverify_jwt)

## Ventana de prueba exclusiva de DEV

El destino es **DEV `btvrtxdizqsqrzdsgvsj`** y la única función autorizable en este procedimiento es **`ops-telemetry-admin-proxy`**. Ejecuta los pasos que escriben en DEV después de recibir autorización expresa. El único acceso a OPS en esta ventana es de lectura. Las instrucciones usan Supabase CLI 3.4.0 con una identidad de administración autorizada para DEV con permisos `edge_functions_write`, `edge_functions_secrets_read` y `edge_functions_secrets_write`. Mantén las credenciales en el cliente autenticado.

### 1. Verifica la línea base y prepara la recuperación

- Mediante el MCP de DEV, comprueba que el proxy sigue en versión 1, `ACTIVE`, con `verify_jwt = true`, `import_map = false` y hash de bundle `3be610379a99fdb61368666c2c59bd97da155f770cd229baaa8292c149229fd8`. Los dos archivos de fuente de esa versión coinciden con `1d69d95`, salvando los finales de línea. Si cambia la versión, el hash o la configuración, detén la ventana y vuelve a verificar la fuente activa para preparar su recuperación.
- En **Edge Functions → Secrets** de DEV confirma que el indicador `SUPPORT_OPS_ROLE_DIAGNOSTIC_ENABLED` está ausente. Si ya existe, detén la preparación hasta confirmar el estado que se debe restaurar. Verifica que existan los nombres `SUPPORT_OPS_URL` y `SUPPORT_OPS_SECRET_KEY` sin abrir sus valores.
- Desde la sesión admin de DEV, confirma que funcionan el resumen y el detalle de DLQ. Registra los estados HTTP. Ejecuta el SQL de ACL en Referidos OPS inmediatamente antes de la ventana y guarda hora, permisos efectivos y conjunto de roles. Durante la comprobación deben quedar suspendidos los cambios de ACL, roles y esquema del recurso.
- En PowerShell, desde el worktree de la rama de revisión, prepara una copia local del código previamente verificado. Confirma que el SHA actual coincide con el commit aprobado en el PR, que CI pasó y que el directorio de trabajo no contiene cambios en el proxy, su dependencia ni el TOML.

```powershell
$devRef = 'btvrtxdizqsqrzdsgvsj'
$proxy = 'ops-telemetry-admin-proxy'
$flag = 'SUPPORT_OPS_ROLE_DIAGNOSTIC_ENABLED'
$repo = (git rev-parse --show-toplevel).Trim()
$app = Join-Path $repo 'apps/referidos-app'
$backup = Join-Path (Split-Path -Parent $repo) ('dev-dlq-proxy-v1-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
New-Item -ItemType Directory -Path $backup -ErrorAction Stop | Out-Null
$zip = Join-Path $backup 'verified-source.zip'
$paths = @(
  'apps/referidos-app/supabase/config.toml',
  'apps/referidos-app/supabase/functions/ops-telemetry-admin-proxy/index.ts',
  'apps/referidos-app/supabase/functions/_shared/support.ts'
)
git archive --format=zip "--output=$zip" 1d69d95849c30cafcc889a1dc6a4bdc5628e5546 -- @paths
if ($LASTEXITCODE -ne 0) { throw 'Falló la preparación de la copia de reversión' }
Expand-Archive -LiteralPath $zip -DestinationPath (Join-Path $backup 'source') -ErrorAction Stop
$rollbackApp = Join-Path $backup 'source/apps/referidos-app'
Add-Content -LiteralPath (Join-Path $rollbackApp 'supabase/config.toml') -Value @'

[functions.ops-telemetry-admin-proxy]
verify_jwt = true
'@
```

### 2. Despliega sólo el proxy y verifica los metadatos

Con autorización, ejecuta el comando desde el directorio de la aplicación que contiene el TOML revisado. El nombre de la función y el destino DEV son obligatorios. Usa `--use-api` para empaquetar sin Docker. Omite `--no-verify-jwt` y `--prune`. [CLI de Edge Functions](https://supabase.com/docs/reference/cli/supabase-functions-deploy)

```powershell
supabase functions deploy $proxy "--remote=$devRef" --workdir $app --use-api
if ($LASTEXITCODE -ne 0) { throw 'Falló el despliegue del proxy de DEV' }
```

Verifica por MCP o Dashboard la versión nueva, `ACTIVE` y `verify_jwt = true`. Repite el resumen y el detalle como admin y verifica que la acción diagnóstica, todavía deshabilitada, responde HTTP 400 `unsupported_action`. Si se pierde la verificación JWT o falla alguna lectura habitual, aplica la reversión sin habilitar el indicador.

### 3. Habilita, invoca y coteja OPS

```powershell
supabase secrets set "${flag}=true" "--remote=$devRef" --workdir $app
if ($LASTEXITCODE -ne 0) { throw 'No se confirmó la activación del indicador de DEV' }
```

Abre la consola de desarrollador de la aplicación DEV de confianza con la sesión admin ya iniciada. Usa su cliente existente. Este fragmento comprueba el destino y muestra sólo los campos de diagnóstico. Evita exportar cabeceras, tokens y filas.

```javascript
await (async () => {
  const client = globalThis.__referidos_supabase_client__;
  if (!client || new URL(client.supabaseUrl).origin !== "https://btvrtxdizqsqrzdsgvsj.supabase.co") {
    throw new Error("Abre la aplicación conectada a DEV");
  }
  const { data, error, response } = await client.functions.invoke("ops-telemetry-admin-proxy", {
    body: { action: "diagnose_ops_service_role" },
  });
  const httpResponse = response ?? error?.context;
  const result = data ?? await httpResponse?.clone?.().json().catch(() => null);
  console.log({
    status: httpResponse?.status ?? null,
    environment: result?.environment === "dev" ? "dev" : null,
    ok: result?.ok === true,
    service_role_confirmed: result?.service_role_confirmed === true,
    error: ["unsupported_action", "forbidden", "ops_privilege_unconfirmed", "diagnostic_configuration_invalid"]
      .includes(result?.error) ? result.error : null,
  });
})();
```

Exige HTTP 200 con `environment: "dev"`, `ok: true` y `service_role_confirmed: true`. En otra sesión DEV válida sin perfil admin, repite la invocación y exige HTTP 403. Una llamada sin sesión debe resultar rechazada. Repite el SQL de OPS inmediatamente después y coteja permisos, recurso y roles con el preflight. Conserva sólo las horas, el resultado del catálogo, los estados HTTP y la versión del proxy. Un HTTP 200 por sí solo, un fallo de autorización, un error de lectura o una ACL distinta dejan el resultado inconcluso.

### 4. Retira el indicador y revierte si falla

Quita el indicador también si se interrumpe la prueba o falla una validación. Desde la sesión admin de DEV, confirma HTTP 400 `unsupported_action` y comprueba que resumen y detalle conservan sus resultados esperados. Vuelve a confirmar `verify_jwt = true`.

```powershell
supabase secrets unset $flag "--remote=$devRef" --workdir $app
if ($LASTEXITCODE -ne 0) { throw 'No se confirmó el retiro del indicador de DEV' }
```

Si falla la prueba o el flujo habitual tras publicar, usa la copia de fuente anterior, con `verify_jwt = true`, para desplegar de nuevo únicamente el proxy de DEV. Si el comando inicial falló y los metadatos confirman que sigue activa la versión 1, registra ese estado.

```powershell
supabase functions deploy $proxy "--remote=$devRef" --workdir $rollbackApp --use-api
if ($LASTEXITCODE -ne 0) { throw 'Falló la reversión del proxy de DEV' }
```

La reversión publica una versión nueva con la fuente anterior. El bundle recompilado puede tener un hash distinto porque las dependencias remotas se resuelven de nuevo. Verifica fuente y metadatos por MCP, confirma la ausencia del indicador, comprueba que una sesión no admin sigue denegada y valida resumen y detalle con el admin de DEV. Si la ACL de OPS se apartó del preflight, documenta la diferencia para revisión.

Esta ventana sólo puede acreditar DEV. STAGING y PROD requieren sus propias pruebas antes de aprobar `000046`.

## Pruebas locales

Desde este worktree, ejecuta la suite con Deno. Los fixtures sustituyen el acceso a Supabase y usan claves ficticias.

```powershell
node ../../node_modules/deno/bin.cjs test --no-config --no-lock --no-remote --no-npm --no-prompt `
  --allow-read=apps/referidos-app/supabase/functions/ops-telemetry-admin-proxy/index.ts `
  --import-map=tooling/versioning/ops-role-diagnostic-integration/imports.json `
  --allow-env=SUPABASE_URL,SUPPORT_OPS_URL,SUPPORT_OPS_SECRET_KEY,SUPPORT_OPS_ROLE_DIAGNOSTIC_ENABLED `
  tooling/versioning/ops-role-diagnostic-integration/handler_test.ts
```
