# Preflight operativo y piloto de DEV

Este inventario corresponde a la base revisada `89a30397542cf0ce924cf8e4822191b87458aa0a`. El piloto ya se completó. El procedimiento vigente para la contención y la ventana de seguridad que le sigue está en el [plan integral con outbox retenido](held-outbox.md).

## Inventario remoto de solo lectura

El 4 de diciembre de 2026, entre 21:14 y 21:20 de Guayaquil, Supabase CLI 3.4.0 identificó `referidos-app-dev` por el ref explícito `btvrtxdizqsqrzdsgvsj`. PostgreSQL devolvió `supabase_read_only_user` con `transaction_read_only=on` en 17.6. El rótulo `production` de la CLI corresponde a la rama primaria de ese proyecto DEV. Las [consultas de inventario](inventory/) devuelven conteos y metadatos. [Modo de lectura de Supabase CLI](https://supabase.com/docs/reference/cli/supabase-config#supabase-db-query)

| ID | Cron activo | Horario GMT | Última ejecución observada en Guayaquil |
| --- | --- | --- | --- |
| 1 | `support_cleanup_daily` | 03:00 diario | 3 dic. 22:00. Correcta. |
| 5 | `ops_sync_cold_dispatch_q3h` | Cada tres horas, minuto 00 | 4 dic. 19:00. Correcta. |
| 6 | `ops_sync_cleanup_daily` | 03:40 diario | 3 dic. 22:40. Correcta. |
| 7 | `support_macros_cold_sync_3h` | Cada tres horas, minuto 11 | 4 dic. 19:11. Correcta. |
| 3 | `obs_cleanup_daily` | 03:15 diario | 3 dic. 22:15. Última ejecución terminada. |
| 4 | `prelaunch_cleanup_daily` | 03:35 diario | 3 dic. 22:35. Última ejecución terminada. |

Los seis jobs pertenecen a `postgres`. Las últimas tres ejecuciones de cada uno de los cuatro previstos terminaron en `succeeded`, con cero ejecuciones no terminales en el catálogo. Los jobs 3 y 4 corresponden a retención de observabilidad y prelaunch según el repositorio. Programar el corte fuera de sus ejecuciones y verificar esa condición. El plan conserva sus horarios y estados.

- **`pg_net` 0.19.5.** Cola visible vacía y retención configurada de seis horas. En ese periodo se conservaban una respuesta 200 y tres errores de timeout sin estado HTTP. Los logs Edge de 24 horas registraron ocho POST 200 de macros y ocho de telemetría. La cronología por sí sola deja sin atribuir los timeouts y el estado de entrega por fila. [Cola y respuestas de pg_net](https://supabase.com/docs/guides/database/extensions/pg_net)
- **Outbox DEV.** 8.679 filas `pending` elegibles y 1.000 `sending` con más de 20 minutos desde el mismo reclamo. Sus contadores van de 2.063 a 2.338 intentos. Los dominios son 332 de observabilidad, 259 de soporte, 408 de analítica prelaunch y una de waitlist. Hay un despachador configurado para el origen canónico de DEV.
- **Cierre del outbox.** La versión activa 39 de `ops-telemetry-sync-dispatch` coincide por huella con la copia revisada. Al alcanzar ocho intentos, `markRowsFailed()` intenta marcar `dead` con `next_retry_at=null`. El catálogo de DEV confirma `NOT NULL` y los logs registraron 3.600 errores de ese campo en 24 horas. El handler sigue procesando tras un error de escritura, por lo que un 200 de Edge no acredita el cierre. El reclamo siguiente puede recuperar las mismas filas por antigüedad. La evidencia explica por qué no salen de `sending`. Queda por conciliar qué entregas aceptó el destino y por qué tomó esa rama en cada caso. [Escritor revisado](../../dev-edge/evidence/dev-ec50613/files/package/restore/ops-telemetry-sync-dispatch/supabase/functions/ops-telemetry-sync-dispatch/index.ts.txt) · [Reclamo del outbox](../../../../apps/referidos-app/supabase/migrations/20260301_000022_ops_telemetry_outbox_sync.sql)
- **Callbacks y emisores.** En el Postgres de DEV, `version_deploy_requests` tenía cero filas visibles, con RLS inactiva para el lector. El callback está activo en v43. El filtro de las últimas 24 horas no devolvió invocaciones del callback ni del ejecutor. El estado de los emisores externos y de sus registros centrales requiere conciliación propia. En GitHub, cero runs en cola, en ejecución, solicitados, en espera o pendientes en la rama `dev` y en los workflows de release DEV y sync de artefactos locales. El repositorio tenía un runner en línea y desocupado. Este equipo tenía un `Runner.Listener` y cero `Runner.Worker`.

## Piloto de propagación y drenaje

La función nueva `runtime-role-drain-pilot` estaba ausente. Ambas variantes conservan `verify_jwt=true`. El código sólo emite marcadores sintéticos con UUID, revisión y hora. No lee secretos ni hace llamadas a bases, Auth o terceros. V1 permite una petición retenida de 75 segundos y emite primero `admitted` y después `completed` por SSE. V2 responde a sondas nuevas y rechaza nuevas solicitudes retenidas con 409. Pasaron seis pruebas dirigidas, lint, comprobación de tipos y validación local de ambos TOML. [V1](pilot/v1.ts) · [V2](pilot/v2.ts) · [Handler compartido](pilot/handler.ts) · [Configuración JWT](pilot/supabase.toml)

[prepare.mjs](pilot/prepare.mjs) monta ambas variantes y genera sus SHA-256 en un nuevo workdir ignorado del piloto. [observe.mjs](pilot/observe.mjs) contiene las sondas. [Pruebas del handler](pilot/handler.test.ts) · [Pruebas de las sondas](pilot/observe.test.mjs)

**Antes de solicitar el inicio**, confirmar por lectura el ref, que el slug siga libre, los SHA-256 revisados, una sesión de DEV vigente por más de la ventana y disponibilidad del operador para crear, actualizar y retirar ese slug. CLI 3.4.0 requiere `edge_functions_write` para desplegar y eliminar. Los permisos de lectura confirmados no demuestran ese permiso. Usar un solo operador, una solicitud retenida y un máximo de seis sondas tras el segundo despliegue, separadas cinco segundos. Reservar un máximo de diez minutos para el piloto y su retiro, con una única ronda.

Comandos preparados para después de la autorización del piloto. `$pilotRoot` apunta al directorio generado por [prepare.mjs](pilot/prepare.mjs), que sólo escribe bajo `.android-local`.

```powershell
$devRef = 'btvrtxdizqsqrzdsgvsj'
$slug = 'runtime-role-drain-pilot'
# Después de confirmar ausencia del slug y revisar los SHA-256 de V1.
supabase functions deploy $slug "--remote=$devRef" --workdir (Join-Path $pilotRoot 'v1') --use-api
# Después de haber recibido el marcador admitted de V1, durante esa solicitud.
supabase functions deploy $slug "--remote=$devRef" --workdir (Join-Path $pilotRoot 'v2') --use-api
# Al concluir la prueba y verificar que ID y slug pertenecen a este piloto.
supabase functions delete $slug "--remote=$devRef" --workdir (Join-Path $pilotRoot 'v2')
```

1. Leer metadatos de DEV tras cada despliegue. Guardar ID, versión, estado, JWT y huella de bundle si se publica. El SHA de fuentes locales y la huella del bundle de la plataforma son evidencias distintas. Con V1, comprobar un 401 sin autenticación y una sonda autenticada 200. Usar el cliente Supabase ya autenticado de DEV con [observe.mjs](pilot/observe.mjs), pasando ese cliente a `createDevPilotObserver(supabase)`. El observador valida el origen y usa `functions.invoke` sin mostrar el JWT.
2. Llamar a `hold()` una sola vez. Registrar el marcador `admitted` de V1 en el cliente antes de iniciar la sustitución. Si el primer marcador no llega en diez segundos, cancelar la sustitución y esperar a que la solicitud se extinga dentro de su plazo. Cotejar la versión servida con `probe()`, usando la misma sesión y el mismo observador para ordenar las recepciones. Conservar marcas de recepción, UUID sintético, estado, revisión y `sb-request-id`, ejecución y región cuando sean visibles. [Logs Edge y correlación](https://supabase.com/docs/guides/functions/logging) · [Límites de Edge Functions](https://supabase.com/docs/guides/functions/limits)
3. **Resultado favorable.** La primera sonda tras el segundo despliegue recibe V2 antes de `completed` de V1. La solicitud previa termina con el mismo UUID y revisión V1. Las seis sondas de la ronda devuelven sólo V2 en la ruta muestreada. Registrar cualquier V1 posterior, error de gateway o falta de marcador como falta de evidencia para un corte limpio. Si V1 ya terminó antes de observar V2, el cambio de versión puede verificarse y la convivencia queda sin demostrar. Ante JWT incorrecto, identidad distinta, colisión de slug o respuesta de gestión perdida, detener los despliegues y volver a leer el estado real.
4. Cerrar el piloto tras el resultado o el aborto. Esperar el fin o timeout de la solicitud retenida. Retirar exclusivamente el ID/slug propio verificado y confirmar su ausencia por gestión. Si se pierde la respuesta de retirada, leer primero el catálogo. Conservar los marcadores y los estados con los identificadores de correlación. La autorización comprende los dos paquetes de ese slug, las invocaciones acotadas y su retirada.

En caso favorable, el piloto acredita la sustitución y el destino observado de una solicitud HTTP anterior en la ruta muestreada. Queda por demostrar la propagación de cada slug sensible, la cobertura de regiones y de rutas con su configuración JWT, el drenaje de tareas en segundo plano y la conciliación de efectos iniciados en SQL, Auth, `pg_net` y OPS. Un inventario Edge actualizado, un 503 o el silencio de logs por sí solos dejan abiertos esos resultados.

## Preparación de la ventana completa

La contención del outbox se acredita primero, con los jobs 5 y 6 pausados y el encolado retenido. La ventana de autoridad aplica después sus propias pausas y reabre únicamente rutas y jobs comprobados ajenos al outbox. El historial de entregas, la retención y la reanudación de telemetría tienen un procedimiento independiente. [Orden vigente, pruebas y autorizaciones](held-outbox.md)
