# Ventana de diagnóstico del rol de OPS en STAGING

Este procedimiento comprueba si la credencial que usa `ops-telemetry-admin-proxy` en **STAGING (`iegjfeaadayfvqockwov`)** tiene en Referidos OPS los privilegios necesarios después de revocar el acceso público al detalle de DLQ en `000046`. La acción temporal hace un `HEAD` a `public.support_apps.id` con la credencial existente, un límite de una fila, un plazo de cinco segundos y redirecciones rechazadas. Su respuesta se limita al entorno y los indicadores de éxito. El proxy valida el destino OPS y exige un JWT válido de STAGING y un perfil `admin` del runtime antes de llegar a esa acción.

La preparación se realizó en solo lectura el **30 de noviembre de 2026**, hora de Ecuador. Los comandos que escriben se reservan para una ventana expresamente autorizada. La evidencia de DEV se conserva por separado y sólo acredita DEV. Esta ventana tampoco acredita PROD.

## Preflight registrado

| Comprobación | Evidencia de STAGING |
| --- | --- |
| Función activa por MCP | `ops-telemetry-admin-proxy`, ID `5c8894f9-d423-4af2-907d-d4bfc57c870e`, versión `1`, estado `ACTIVE`. |
| Configuración | `verify_jwt = true`, `import_map = false`. |
| SHA-256 del bundle activo | `3be610379a99fdb61368666c2c59bd97da155f770cd229baaa8292c149229fd8`. |
| Fuente activa | `functions/ops-telemetry-admin-proxy/index.ts` y `functions/_shared/support.ts` coinciden con `1d69d95849c30cafcc889a1dc6a4bdc5628e5546`, tras normalizar finales de línea. |
| Secretos, sólo nombres | Presentes `SUPPORT_OPS_URL` y `SUPPORT_OPS_SECRET_KEY`. Ausente `SUPPORT_OPS_ROLE_DIAGNOSTIC_ENABLED`. |
| Recurso de OPS por MCP en solo lectura | `public.support_apps` es una tabla ordinaria con RLS desactivada. `SELECT` efectivo en `id` únicamente para `service_role` entre los roles de API del catálogo. `PUBLIC` carece de `SELECT` de tabla y columna. `anon`, `authenticated` y `authenticator` tienen `USAGE` del esquema y carecen de `SELECT` sobre `id`. `service_role` también tiene `USAGE`. |
| PWA y llamada pública | La raíz de la PWA y `app-config.js` respondieron HTTP 200 y la configuración publicada apunta al ref de STAGING. La ruta directa `/admin/dashboard/telemetry-dlq` devolvió 404. Abre la raíz para iniciar sesión y navega dentro de la PWA. El POST anónimo al proxy devolvió HTTP 401. |
| Pruebas del diagnóstico | Nueve pruebas locales de Deno pasaron. Cubren el handler, el destino STAGING, la protección de la acción y los fallos de lectura de OPS con credenciales ficticias. |
| Línea base funcional con sesiones reales | Pendientes las lecturas de admin y el rechazo con un usuario autenticado cuyo perfil existe y carece del rol `admin`. Se deben completar antes del despliegue. |

Las dos copias y `preflight-staging.json` están en `.android-local/staging-dlq-proxy-20261130-002526/`, excluida de Git. La copia `candidate/apps/referidos-app` usa la implementación `0349cd166d568ed16fe8f63ab7f498c4c246a512`. La copia `rollback/apps/referidos-app` usa la fuente activa comprobada de `1d69d95`. Cada una contiene únicamente los dos archivos de fuente y un TOML de proyecto independiente con `[functions.ops-telemetry-admin-proxy]` y `verify_jwt = true`. Ambas configuraciones pasaron la validación local de Supabase CLI 3.4.0. Las huellas de fuente y el resultado de catálogo están en la evidencia local. El workdir `read-only` se usa para verificar nombres de secretos sin mezclar cachés con las dos copias.

## 1. Reconfirma la línea base y prepara la recuperación

1. Usa la CLI autenticada con permisos autorizados para leer metadatos y gestionar únicamente esta función y el indicador temporal de STAGING durante la ventana. La preparación confirmó el acceso de lectura. Antes de empezar, asegura que la misma identidad pueda eliminar el indicador y volver a publicar el proxy durante toda la ventana.
2. Repite la comparación por MCP del ID, estado, versión, SHA-256, JWT, import map y ambos archivos activos con el preflight. Repite la lectura de nombres de secretos y verifica las huellas de ambas copias. Si cambió el proxy activo, prepara una copia de recuperación de la nueva fuente verificada antes de continuar. Si el indicador ya existe, detén la ventana y resuelve el estado inicial con el responsable de STAGING.
3. Ejecuta en Referidos OPS la [consulta de catálogo de solo lectura](ops-support-role-diagnostic.md#evidencia-inicial-de-ops) y coteja tabla, RLS, permisos y conjunto de roles con el preflight. Acuerda una ventana sin cambios de esquema, ACL o roles de ese recurso y sin despliegues concurrentes del proxy. Dos lecturas de catálogo sólo acreditan sus respectivos instantes.
4. Completa el bloque funcional de la sección siguiente. Exige resumen y detalle HTTP 200 como admin, diagnóstico apagado HTTP 400, llamada anónima HTTP 401 y llamadas del usuario autenticado con perfil no admin HTTP 403. Usa sesiones separadas de STAGING. Un `401` o `404` del usuario autenticado deja pendiente la prueba de rol del perfil. Registra horas, versión y resultados. Si falta alguna evidencia, detén el cambio.

En PowerShell, fija los destinos explícitos y valida de nuevo las configuraciones locales. El vínculo local a OPS queda intacto. Si la versión de la CLI difiere de la validada, vuelve a comprobar su resolución de destino y JWT antes de la ventana. [Resolución de configuración en CLI 3.4.0](ops-support-role-diagnostic.md#configuración-jwt-verificada)

```powershell
$stagingRef = 'iegjfeaadayfvqockwov'
$proxy = 'ops-telemetry-admin-proxy'
$flag = 'SUPPORT_OPS_ROLE_DIAGNOSTIC_ENABLED'
$prepRoot = 'C:/Dev/referidos-app/.android-local/staging-dlq-proxy-20261130-002526'
$candidateApp = Join-Path $prepRoot 'candidate/apps/referidos-app'
$rollbackApp = Join-Path $prepRoot 'rollback/apps/referidos-app'
$readOnlyApp = Join-Path $prepRoot 'read-only'

supabase --version
foreach ($workdir in @($candidateApp, $rollbackApp)) {
    supabase config validate --workdir $workdir --output-format json
    if ($LASTEXITCODE -ne 0) { throw "Configuración inválida en $workdir" }
}
```

Para comprobar secretos, usa **STAGING → Edge Functions → Secrets** y verifica únicamente sus nombres. Si usas CLI, captura el JSON en memoria y publica sólo los indicadores de presencia siguientes. Usa el mismo bloque después de habilitar y al retirar el indicador. Evita el modo de depuración, las cabeceras y volcar la respuesta cruda.

```powershell
$listedSecrets = supabase secrets list "--remote=$stagingRef" --workdir $readOnlyApp --output-format json
try {
    if ($LASTEXITCODE -ne 0) { throw 'Falló la consulta de nombres en STAGING' }
    $secretList = $listedSecrets | Out-String | ConvertFrom-Json -ErrorAction Stop
    if ($null -eq $secretList.secrets) { throw 'Respuesta inesperada del listado de STAGING' }
    $secretNames = $secretList.secrets.name
    [pscustomobject]@{
        opsUrlPresent = 'SUPPORT_OPS_URL' -in $secretNames
        opsSecretPresent = 'SUPPORT_OPS_SECRET_KEY' -in $secretNames
        diagnosticFlagPresent = $flag -in $secretNames
    }
} finally {
    Remove-Variable listedSecrets, secretList, secretNames -ErrorAction SilentlyContinue
}
```

## 2. Comprueba las lecturas y la autenticación

Abre la [raíz de la PWA de Referidos STAGING](https://referidosapp-staging.netlify.app/) e inicia sesión. Ejecuta el fragmento en la consola de esa aplicación. Usa `admin-normal` para el admin, `non-admin` en una sesión separada con un perfil existente sin rol admin, y `admin-diagnostic` sólo durante la prueba habilitada. El fragmento usa el cliente Supabase de la aplicación, verifica la URL exacta de respuesta del proxy y muestra únicamente estados y booleanos. El detalle se consulta con un grupo sintético y un límite de una fila.

```javascript
await (async () => {
  const mode = "admin-normal";
  const site = "https://referidosapp-staging.netlify.app";
  const runtime = "https://iegjfeaadayfvqockwov.supabase.co";
  const slug = "ops-telemetry-admin-proxy";
  const endpoint = `${runtime}/functions/v1/${slug}`;
  const client = globalThis.__referidos_supabase_client__;
  if (location.origin !== site || client?.supabaseUrl?.replace(/\/$/, "") !== runtime) {
    throw new Error("Abre la PWA de Referidos conectada a STAGING");
  }

  const preview = { action: "fetch_dlq_purge_preview", payload: { limit: 1 } };
  const detail = {
    action: "fetch_dlq_purge_events",
    payload: { groupKey: "audit_no_matching_group", limit: 1, offset: 0 },
  };
  const diagnostic = { action: "diagnose_ops_service_role" };
  const checks = {
    "admin-normal": [
      ["preview", preview, 200, (body) => body?.ok === true && body?.action === preview.action
        && !!body?.data?.summary && Array.isArray(body?.data?.groups)],
      ["detalle", detail, 200, (body) => body?.ok === true && body?.action === detail.action
        && Array.isArray(body?.data?.events)],
      ["diagnosticoApagado", diagnostic, 400, (body) => body?.error === "unsupported_action"],
    ],
    "non-admin": [preview, detail, diagnostic].map((request) =>
      [request.action, request, 403, (body) => body?.error === "forbidden"]),
    "admin-diagnostic": [
      ["service_role_confirmed", diagnostic, 200, (body) => body?.ok === true
        && body?.environment === "staging" && body?.service_role_confirmed === true],
    ],
  };
  if (!Object.hasOwn(checks, mode)) throw new Error("Modo de comprobación inválido");

  const results = {};
  for (const [name, request, status, matches] of checks[mode]) {
    const { data, error, response } = await client.functions.invoke(slug, { body: request });
    const httpResponse = response ?? error?.context;
    const body = data ?? await httpResponse?.clone?.().json().catch(() => null);
    results[name] = {
      http: httpResponse?.status ?? null,
      ok: httpResponse?.url === endpoint && httpResponse?.status === status && matches(body),
    };
  }
  console.log(results);
})();
```

Verifica el bloqueo anónimo desde PowerShell con llamadas sin credenciales. Ambos resultados deben ser HTTP 401. Guarda únicamente los campos de resultado.

```powershell
foreach ($action in @('fetch_dlq_purge_preview', 'diagnose_ops_service_role')) {
    $status = $null
    try {
        $response = Invoke-WebRequest -Uri "https://$stagingRef.supabase.co/functions/v1/$proxy" `
            -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 15 -Method Post `
            -ContentType 'application/json' -Body (@{ action = $action } | ConvertTo-Json -Compress) `
            -ErrorAction Stop
        $status = [int]$response.StatusCode
    } catch {
        if ($null -ne $_.Exception.Response) { $status = [int]$_.Exception.Response.StatusCode }
    }
    [pscustomobject]@{ action = $action; http = $status; ok = ($status -eq 401) }
}
```

## 3. Publica sólo el proxy candidato después de la autorización

```powershell
supabase functions deploy $proxy "--remote=$stagingRef" --workdir $candidateApp --use-api
if ($LASTEXITCODE -ne 0) { throw 'Estado de despliegue por conciliar en STAGING' }
```

Verifica en MCP que el mismo ID siga `ACTIVE`, con `verify_jwt = true`, sin import map y con ambos archivos iguales a la copia candidata. Guarda el hash y la versión que reporta Supabase. Exige la ausencia del indicador y repite toda la línea base funcional. Si una comprobación falla, pasa a la retirada y restauración sin habilitar el diagnóstico.

## 4. Habilita y verifica durante la ventana autorizada

Prepara ambas sesiones, deja disponible el comando de retirada y registra la hora límite. Usa diez minutos como máximo desde el intento de activar el indicador. Si se pierde una confirmación o la sesión admin, comienza la retirada inmediatamente.

```powershell
supabase secrets set "${flag}=true" "--remote=$stagingRef" --workdir $candidateApp
if ($LASTEXITCODE -ne 0) { throw 'Estado del indicador por conciliar en STAGING' }
```

Comprueba la presencia del indicador y que el ID, estado, hash del candidato, JWT, import map y fuente siguen siendo los verificados. Un cambio de secretos puede incrementar el número de versión del proxy aunque el hash y el código permanezcan iguales. Registra la versión observada en cada paso. Ejecuta `admin-diagnostic` desde la sesión real de admin, repite `non-admin` y repite los POST anónimos. El diagnóstico sólo queda confirmado si devuelve HTTP 200 con `environment: "staging"`, `ok: true` y `service_role_confirmed: true`, las sesiones sin privilegios son rechazadas y el catálogo de OPS inmediatamente después conserva la misma tabla, RLS, ACL y roles. Guarda el resultado estructurado del fragmento. Prioriza retirar el indicador si la lectura de OPS se demora.

## 5. Deshabilita, restaura y verifica

Retira únicamente el indicador introducido por esta ventana, incluso si el diagnóstico falla o el comando de activación pierde su respuesta. Si la lista de nombres ya confirma su ausencia, registra el estado y pasa a la verificación. Comprueba el resultado de la retirada con la lectura de nombres y, mientras siga activo el candidato, comprueba `admin-normal`. Si la sesión admin dejó de estar disponible, restaura la función y completa las pruebas funcionales cuando vuelva la sesión.

```powershell
supabase secrets unset $flag "--remote=$stagingRef" --workdir $candidateApp
if ($LASTEXITCODE -ne 0) { throw 'Retirada del indicador por conciliar en STAGING' }
```

Restaura la copia anterior incluso si el diagnóstico fue exitoso. Antes de escribir, confirma por MCP que el proxy activo es el candidato de esta ventana. Si el intento inicial dejó activa la fuente original con su configuración, registra que ya está restaurado. Si aparece una tercera versión con otra fuente o configuración, detén la sobrescritura y coordina con el responsable de STAGING. Retira el indicador si está confirmado que lo introdujo esta ventana y registra cualquier retirada pendiente.

```powershell
supabase functions deploy $proxy "--remote=$stagingRef" --workdir $rollbackApp --use-api
if ($LASTEXITCODE -ne 0) { throw 'Restauración del proxy por conciliar en STAGING' }
```

Confirma por MCP el mismo ID activo, `verify_jwt = true`, `import_map = false` y los dos archivos iguales a la fuente de reversión. Registra la nueva versión y hash que reporte Supabase. La recompilación puede cambiar el hash del bundle original. Confirma la ausencia del indicador y repite `admin-normal`, `non-admin` y los POST anónimos. Si aún falta la verificación de ACL posterior, complétala en OPS en solo lectura y registra el momento de la consulta.

Ante errores de red, permisos o respuestas perdidas, consulta primero el estado real del proxy y del indicador. Repite a lo sumo una vez la operación exacta y acotada si la lectura demuestra que sigue pendiente y tienes permiso. Si el estado sigue siendo incierto, informa el último ID, versión, hash, JWT y estado del indicador que pudiste comprobar, e identifica la acción de recuperación que queda pendiente. Si el retiro del indicador falla y sigue activo el candidato, prioriza restaurar el código original verificado para retirar la acción, siempre que se mantenga el permiso de despliegue y el proxy activo aún sea el candidato. La limpieza del indicador queda abierta hasta confirmar su ausencia. La ventana sólo se cierra con el indicador ausente, el código original verificado y las comprobaciones funcionales de restauración completas.

## Evidencia y decisión

Guarda un registro de la futura ventana junto a `preflight-staging.json` en la carpeta ignorada de STAGING. Incluye horas, ACL anterior y posterior, versiones, hashes, JWT, verificación del código, presencia del indicador, resultados HTTP, resultado de privilegios y restauración. Evita guardar credenciales, cuerpos de respuesta, datos DLQ o evidencia de DEV en ese archivo.

**Preflight técnico preparado. Ejecución pendiente.** Antes de publicar en STAGING hacen falta la línea base funcional de admin y de usuario autenticado sin rol admin, una comprobación actual de que el estado sigue coincidiendo y la autorización expresa de la ventana. La disponibilidad de escritura y recuperación corresponde a la identidad autorizada de STAGING. Los nombres de secretos y las lecturas de DLQ por sí solos dejan sin comprobar el rol efectivo de la credencial. `000046` queda fuera de esta ventana.
