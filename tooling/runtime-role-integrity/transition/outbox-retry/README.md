# Outbox de DEV y cierre de reintentos

**GO para preparar una intervención específica del outbox. NO-GO para activarla.** El [piloto de propagación](../dev-window/) comprobó que una petición V1 podía continuar 73,9 segundos tras observar V2 en la región muestreada. La intervención exige evidencia de cierre y drenaje para cada entrada del outbox.

Para recuperar eventos nuevos antes de aplicar la integridad de roles se requiere la variante exclusiva de máquina. Su preflight, las consultas autorizables de OPS y el corte independiente se detallan en el [procedimiento para DEV](standalone-dev.md).

## Inventario del 4 de diciembre de 2026

[Consulta de inventario](inventory.read-only.sql) sobre el proyecto DEV `btvrtxdizqsqrzdsgvsj`, a las 22:06:23 de Guayaquil. PostgreSQL respondió como `supabase_read_only_user` con `transaction_read_only=on` y RLS inactiva para ese lector sobre el outbox. Los agregados cubren toda la tabla en una sola consulta, sin paginación ni `LIMIT`. La consulta no devuelve filas individuales, claves de eventos, contenido ni errores crudos.

| Estado | Filas | Altas de cola en 2026, hora de Guayaquil | Más de 180 días | Reclamos por fila |
| --- | ---: | --- | ---: | --- |
| `pending` | 8.679 | 28 mar. 18:28:52 a 21 nov. 11:26:41 | 8.657 | 0. Todas elegibles. |
| `sending` | 1.000 | 18 feb. 05:03:56 a 21 mar. 09:02:13 | 1.000 | 2.064–2.339. Mediana 2.196 y p95 2.279. |
| `sent`, `failed`, `dead` | 0 | — | 0 | — |

| Dominio | `pending` | `sending` | Reclamos por fila `sending` |
| --- | ---: | ---: | --- |
| Observabilidad | 454 | 332 | 2.064–2.339 |
| Analítica de prelaunch | 8.198 | 408 | 2.068–2.277 |
| Waitlist de prelaunch | 5 | 1 | 2.163 |
| Soporte | 22 | 259 | 2.192–2.301 |
| **Total** | **8.679** | **1.000** | **2.187.100 reclamos acumulados en estas filas** |

El total es **9.679 filas y 9.679 claves distintas**. El evento más antiguo data del 22 de enero a las 18:26:50. Las 1.000 filas `sending` superaban el umbral de ocho reclamos y se habían reclamado a las 22:00:04. La captura anterior mostraba 1.000 `sending` con más de 20 minutos desde su reclamo y un mínimo y máximo de intentos inferiores en una unidad. A las 22:06 ya estaban dentro de ese plazo. El reclamo recupera filas vencidas y da prioridad a las más antiguas, con un máximo de 1.000 por ejecución. El total acumulado se limita a los reclamos persistidos en las filas de la captura.

- **Error persistido.** Las 1.000 filas `sending` conservaban `not_acked_by_ops_ingest`. Las 8.679 `pending` carecían de error. Una fila puede conservar un error anterior si su actualización posterior falla.
- **Errores observados en logs.** En las 24 horas cerradas el 4 de diciembre a las 22:04:41, hora de Guayaquil, se observaron 3.682 entradas `ops_sync_mark_failed_error`, todas relacionadas con la restricción `NOT NULL` de `next_retry_at`. En el mismo intervalo se observaron ocho respuestas HTTP 200 del despachador. Los conteos se limitan a la ventana consultada y dependen de la retención de logs. Un HTTP 200 del despachador puede coexistir con errores al grabar resultados. [Filtro de errores](../dev-window/inventory/outbox-errors.clickhouse.sql)
- **Posibles duplicados.** Se observaron seis grupos de 19 filas en total con igual dominio, tabla, fila y aplicación de origen, tipo de evento y hora, pero con claves distintas. Había 13 filas reclamadas en esos grupos y tres grupos con más de una fila reclamada. Se desconoce si son el mismo evento lógico o si llegaron al receptor. Los reclamos repetidos de una misma clave tampoco acreditan múltiples entregas.
- **Vías de reclamo y poda.** El [catálogo de DEV](catalog.read-only.sql) confirmó `NOT NULL` y `EXECUTE` efectivo de `anon` y `authenticated` sobre tres RPC `SECURITY DEFINER`. Son `ops_sync_claim_outbox(integer)`, `ops_sync_cleanup(integer,integer,integer,integer,integer,integer)` y `ops_sync_trigger_cold_dispatch()`. No se invocaron. La pausa de cron por sí sola deja estas entradas abiertas. El SQL candidato incluye las tres en la revocación de permisos cliente y conserva `service_role`. [SQL candidato](../../migration/20261202000001_runtime_usuario_authority.sql)

## Estados y garantías del candidato

El ajuste recuperado de `971b55c` conserva el valor existente de `next_retry_at` al pasar a `dead`. El cierre ahora compara el ID, la clave y la generación reclamada mediante `status`, `attempts` y `last_attempt_at`. Ante una respuesta de escritura perdida, sólo se cuenta un cierre que pueda releerse con esa misma generación y el valor esperado. Una escritura incierta devuelve HTTP 503 con `persistence_unconfirmed`. `remote_accepted` contiene los acuses positivos verificables del lote y `sent` cuenta los cierres persistidos en DEV. [Despachador](../../../../apps/referidos-app/supabase/functions/ops-telemetry-sync-dispatch/index.ts) · [Validación y persistencia](../../../../apps/referidos-app/supabase/functions/ops-telemetry-sync-dispatch/delivery.ts)

| Estado | Criterio y comportamiento |
| --- | --- |
| `pending` | Sólo se reclama una fila habilitada, sin intentos y con fecha elegible. Cero reclamos en el historial local deja pendiente acreditar efectos en el destino. |
| `sending` | El reclamo es exclusivo y avanza la generación. Timeout, respuesta perdida, acuse incompleto o clave duplicada sin procedencia exacta conservan este estado. El vencimiento por sí solo no reactiva reclamos ni poda. |
| `failed` | El reintento programado se limita a filas habilitadas con rechazo explícito por clave o evidencia de no entrega revisada, y con menos de ocho intentos. Ante fallo de la escritura se relee el estado y se mantiene el resultado pendiente si no hay confirmación. |
| `sent` | Cuenta como envío confirmado cuando hay un acuse válido del proyecto y del lote, sin ambigüedad de duplicados, y persistencia verificada por generación. |
| `dead` | Cierre terminal de un rechazo comprobado. Conserva la fecha anterior y queda fuera del reclamo. Las filas históricas quedan fuera de la retención hasta revisar sus evidencias. |

El receptor versionado devuelve juntas las claves de aceptaciones y duplicados y cuenta ambas en `accepted_count`. Su registro de idempotencia usa `source_event_key` como clave global y conserva metadatos de origen y tenant. Cuando el recibo combina aceptaciones y duplicados, sus claves positivas quedan pendientes hasta acreditar la procedencia de cada una. Los rechazos explícitos del lote sólo se usan en la cadena de filas habilitadas, que empieza sin reclamo o tras verificar todos los intentos anteriores. Un 200 incompleto, una clave fuera del lote, una contradicción o un error de red conserva lo desconocido. El código cierra la solicitud con HTTP 502 cuando hay entregas desconocidas y no hay errores de persistencia. `unknown` contabiliza incertidumbre de entrega y `persistence_unconfirmed` incertidumbre de escritura. Una fila puede aparecer en ambos conteos. [Receptor versionado](../../../../apps/referidos-ops/supabase/functions/ops-telemetry-ingest/index.ts) · [Registro de idempotencia versionado](../../../../apps/referidos-ops/supabase/migrations/20260318_000034_ops_telemetry_versioning_domain.sql)

## Cierre de entradas

El [SQL aislado](guarded-dispatch.sql) se conserva fuera de las migraciones activas y deja todas las filas existentes y las nuevas que entren durante la pausa con `dispatch_eligible=false`. Preserva estados, intentos y marcas de las filas existentes. El catálogo anterior acredita exposición de las tres RPC a clientes. El SQL revoca privilegios efectivos de clientes y verifica `service_role`. Tiene en cuenta el acceso directo sobre las tablas y las dos vías auxiliares de encolado y configuración que ya están contempladas en el [candidato de roles](../../migration/20261202000001_runtime_usuario_authority.sql).

| Entrada | Cierre y consumidor legítimo |
| --- | --- |
| `ops_sync_claim_outbox(integer)` | Su firma anterior queda cerrada. El Edge candidato usa `ops_sync_claim_outbox(integer,integer)` con protocolo 1 mediante `service_role`. Una base anterior carece de esa firma y el Edge falla antes de enviar. Se preservan lote y bloqueo `FOR UPDATE SKIP LOCKED`. |
| `ops_sync_trigger_cold_dispatch()` | Sólo queda disponible para el propietario y el rol de máquina autorizado. El job 5 con propietario `postgres` conserva la llamada que usa `pg_net` y el token configurado. |
| `ops_sync_cleanup(integer,integer,integer,integer,integer,integer)` | El job 6 conserva los argumentos y su propietario. La limpieza exige elegibilidad y respeta los períodos existentes. La retención deja intactas las filas en espera y los rechazos de procedencia desconocida. |
| `ops_sync_enqueue` y `ops_sync_upsert_runtime_config` | Se preservan los triggers servidor que encolan y los consumidores de máquina. Las lecturas de la configuración y escrituras directas de la cola quedan cerradas a clientes. El despliegue futuro debe comprobar los propietarios efectivos de los triggers y si hay algún emisor legítimo externo. |

Se conserva el JWT del paquete y la separación entre autorización del personal y token de cron del candidato. La prueba local protege ambas ramas antes del reclamo. Las restauraciones y los otros 44 candidatos conservan sus huellas.

El panel inicia el despacho `hot` al abrirse o recuperar visibilidad y lo repite mientras está visible. El job 5 inicia el despacho `cold`; el 6 sólo ejecuta retención. La barrera debe cubrir ambas entradas Edge y las RPC directas. La migración integral de roles revoca los permisos por nombre, por lo que también cubre la sobrecarga del protocolo 1 si se instala primero el SQL del outbox. [Despacho desde el panel](../../../../apps/referidos-app/src/admin/ops/useOpsTelemetryHotSync.js) · [Inventario de cron](../dev-window/inventory/cron.read-only.sql) · [SQL de roles](../../migration/20261202000001_runtime_usuario_authority.sql)

## Conciliación y recuperación para una ventana futura

1. **Revalidar DEV.** Con autorización de lectura, renovar el catálogo, las ACL, los propietarios, las versiones Edge y el destino configurado. Comprobar la compatibilidad del recibo con el receptor activo y la duración real de su registro de idempotencia, mediante una autorización aparte para lecturas de OPS. Las 9.679 filas corresponden a la captura anterior. En esta tarea quedan pendientes de cotejo. Las 1.000 `sending` tienen prioridad y las 8.679 `pending` únicamente acreditan cero reclamos locales en esa captura.
2. **Cerrar admisión y drenar.** En la futura ventana autorizada, capturar las definiciones y actividad originales de cron 5 y 6 y pausar sólo esos dos jobs cuando estén fuera de su intervalo de ejecución. El plan de cron integral incluye otros jobs y queda fuera de esta intervención. Instalar el SQL de cierre con el cron pausado para bloquear nuevos reclamos de los handlers anteriores y dejar filas retenidas. La entrada Edge anterior queda sin capacidad de reclamar después de confirmar el cierre SQL. Acreditar por ruta las solicitudes anteriores que ya recibieron trabajo, los IDs de `pg_net`, las consultas en actividad y respuestas del emisor. Las llamadas anteriores que ya reclamaron filas pueden seguir enviando. Si hay actividad cuyo fin no puede acreditarse, mantener la contención y detenerse antes de clasificar o reanudar.
3. **Guardar evidencia privada.** Una vez conciliadas las operaciones en vuelo, tomar la [captura de reconciliación](reconciliation-snapshot.read-only.sql) completa y sin RLS activa para ese lector. Comparar el tamaño con el inventario en la misma captura y guardar SHA-256 del archivo y hora en un área local ignorada. El archivo contiene identidades, generaciones y huellas, por lo que requiere permisos privados. Conservar los payloads originales en su ubicación. Si el transporte limita la exportación, usar una captura consistente y detectar faltantes antes de clasificar.
4. **Resolver por clave exacta.** Cotejar proyecto, entorno, tenant, clave y huella del evento. **Confirmado** requiere evidencia durable de aceptación exacta. **No entregado** requiere evidencia que cubra todos los intentos y la generación actual. **Desconocido** incluye pérdida de respuesta, expiración de recibos, colisiones de identidad o falta de evidencia. Para los seis grupos de 19 filas con claves distintas, cotejar datos y procedencia antes de atribuir duplicados. No consolidar filas ni reintentar por similitud. El [clasificador local](reconcile.mjs) calcula estas disposiciones sobre la captura y evidencia revisada. No realiza consultas, escrituras ni reenvíos.
5. **Aplicar disposiciones sólo con aprobación posterior.** Comparar UUID, clave, estado, reclamo y marcas de captura en una transacción con un único operador por lote. Aceptar únicamente la fila que siga en esa generación. Ante una respuesta perdida, releer por la misma clave y generación. Conservar las filas de resultado desconocido con elegibilidad desactivada. Si se autoriza repetir una entrega, usar la misma clave y verificar el registro idempotente exacto del receptor durante la ventana. Las filas históricas que superaron ocho reclamos requieren decisión explícita y conservan el contador. Un resultado distinto del esperado obliga a detener ese lote.
6. **Reanudar por etapas.** Con drenaje confirmado, guardar el SQL exacto y cotejar ACL y permisos de los procesos de máquina. Instalar el Edge compatible con el protocolo 1. Con el histórico retenido, probar una fila nueva autorizada y verificar acuse y persistencia en ambas puntas. Medir los tiempos y fijar un tamaño de lote comprobado antes de volver al límite habitual. Entonces considerar habilitar el valor predeterminado para nuevas filas. Restaurar job 5 sólo cuando se verifique un ciclo controlado. Restaurar job 6 al final, con recibos y evidencias preservados. El valor predeterminado para filas nuevas no libera filas anteriores. Mantener pausado si no se acredita procedencia, alcance efectivo o idempotencia.
7. **Recuperar ante falla parcial.** Mantener la retención pausada y bloquear nuevos reclamos. Releer SQL, catálogo Edge y generaciones pendientes antes de repetir operaciones. Una restauración de Edge debe conservar el cierre de la firma antigua y la barrera de elegibilidad. No reintroducir el reclamo que vencía `sending` ni los permisos a clientes. Si quedan trabajos inciertos en el receptor, sostener la exclusión de esas filas incluso tras completar la recuperación.

El clasificador acepta la salida del SQL anterior y, opcionalmente, una lista JSON de evidencias obtenidas y verificadas por el operador. Cada evidencia incluye `source_project_ref`, `source_env_key`, `tenant_id`, `source_event_key`, `payload_sha256`, `logical_group_sha256`, `evidence_ref` y `result` de valor `confirmed` o `not_delivered`. La huella de procedencia cubre dominio, tabla, fila, aplicación, tipo y fecha en UTC. Para `not_delivered` exige además `covers_all_attempts=true`, `attempts` y `last_attempt_at` exactos. La CLI sólo imprime conteos. La acreditación de la referencia y su retención sigue siendo trabajo explícito de la futura ventana.

## Verificación local

- Pasaron 32 pruebas Node de escritores, autorización y conciliación con transportes sintéticos. Cubren autorización antes del reclamo, fallo de escritura, confirmación por relectura, generación concurrente, acuse perdido, duplicados, rechazo explícito y la restricción al pasar a `dead`. Se probaron tanto el código del repositorio como el Edge regenerado. [Pruebas del despachador](../../runtime-writers/outbox-terminal.test.mjs) · [Pruebas de conciliación](reconcile.test.mjs)
- PostgreSQL 18 local ejecutó [las pruebas SQL](outbox-safeguards.test.sql) con las definiciones originales de las RPC, filas sintéticas y dos conexiones simultáneas. Pasaron las pruebas de permisos efectivos, reclamos disjuntos, retención del histórico y captura completa de sólo lectura. La prueba de entrada cron ejercita la firma con `pg_net` ausente en el clúster local. La validación HTTP de la máquina queda pendiente para la ventana.
- Se regeneraron y verificaron los 45 paquetes sin red. Pasaron el chequeo de tipos y el empaquetado en Deno del despachador con el lock congelado. Los [respaldos históricos](../../dev-edge/evidence/dev-ec50613/) conservan su contenido. No se ejecutó SQL alojado, se contactó OPS ni se reprocesaron eventos en esta tarea.

```powershell
$env:RUNTIME_ROLE_EDGE_PACKAGE = $paqueteVerificado
$tests = Get-ChildItem -File tooling/runtime-role-integrity/runtime-writers/*.test.mjs,tooling/runtime-role-integrity/staff-gate/*.test.mjs | ForEach-Object FullName
node --test @tests tooling/runtime-role-integrity/transition/outbox-retry/reconcile.test.mjs
powershell -NoProfile -File tooling/runtime-role-integrity/tests/run-local.ps1 -OutboxOnly
```
