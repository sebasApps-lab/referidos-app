# Outbox de DEV y cierre de reintentos

**Decisión.** El ajuste está listo para revisión local. La ventana completa sigue en NO-GO hasta proteger las rutas de despacho y retención y conciliar los resultados desconocidos. El [piloto de propagación](../dev-window/) se puede evaluar independientemente.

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

## Ajuste local y comprobaciones

`markRowsFailed()` omite `next_retry_at` al escribir `dead`, de modo que conserva la fecha existente. Para `failed` sigue calculando la próxima fecha. El reclamo habitual selecciona `pending` y `failed`, por lo que una fila `dead` queda fuera de su selección. El cambio conserva el contrato, los permisos y la configuración JWT del candidato. El generador aplica la corrección al handler de DEV respaldado y actualiza una sola huella de candidato. Las 45 restauraciones y los demás candidatos conservan sus huellas.

[Prueba de regresión](../../runtime-writers/outbox-terminal.test.mjs) contra el código del repositorio, la transformación del original de DEV y el candidato regenerado. Cada variante comprueba los intentos 7, 8 y 2.339 con una persistencia sintética que rechaza `NULL`. Pasaron las tres pruebas nuevas y las siete existentes del overlay. La generación y verificación con `prepare.mjs` confirmaron 45 paquetes. Deno 2.7.12 produjo el bundle del handler modificado con el lock congelado.

El ajuste permite cerrar un estado que hoy falla al persistir. Una fila puede alcanzar `dead` tras un acuse ausente o tras un fallo de escritura local posterior a un acuse válido. La retención puede eliminar filas terminales al vencer su plazo. La autorización de la ventana debe cubrir el tratamiento de estos resultados y la protección de sus evidencias.

## Conciliación propuesta para una ventana autorizada

1. Pausar el despacho y la retención de DEV, incluidos cron 5 y 6, las entradas Edge de trabajo manual, las RPC directas y los emisores de máquina. Verificar el cierre efectivo y drenar trabajos en vuelo. Aplicar el [plan de cron revisado](../dev-window/cron-transition.plan.sql) junto con las barreras de la intervención.
2. Capturar un inventario privado de sólo lectura por fila con el proyecto de origen, clave exacta, identidad del evento, estado, reclamo vigente, número de intentos y marcas temporales. Conservar los payloads y registros originales en su ubicación. Reservar referencias del emisor y la versión del receptor para correlacionar respuestas perdidas.
3. Con autorización de lectura separada para OPS, cotejar recibos duraderos, eventos retenidos y rechazos por clave exacta, proyecto y tenant. El código versionado del receptor deduplica por `source_event_key` y reconoce `accepted` y `duplicate` como acuse. Verificar la implementación activa, si la clave coincide con el origen esperado y cuánto tiempo se conservan las claves y los recibos. Una coincidencia de origen y fecha sirve para investigar los seis grupos. La ausencia de recibo puede deberse a retención o a una respuesta perdida. [Receptor versionado](../../../../apps/referidos-ops/supabase/functions/ops-telemetry-ingest/index.ts) · [Deduplicación versionada](../../../../apps/referidos-ops/supabase/migrations/20260318_000034_ops_telemetry_versioning_domain.sql)
4. Clasificar cada fila como aceptada con acuse durable, rechazada con evidencia terminal, o resultado desconocido. Si posteriormente se autorizan escrituras, aplicar sólo cambios sustentados por evidencia y condicionados a que sigan coincidiendo el estado y el reclamo de la captura. Volver a leer tras respuestas perdidas. Conservar las filas desconocidas para revisión, sin reenvío, cambio a `dead` ni poda. Si no se puede excluirlas del siguiente despacho, mantenerlo pausado.
5. Cualquier reenvío posterior requeriría autorización propia, evidencia suficiente, idempotencia verificada en el destino y la misma clave de origen. Restaurar la retención sólo cuando las filas ambiguas queden protegidas o conciliadas. No se contactó OPS ni se reprocesó ningún evento durante esta revisión.
