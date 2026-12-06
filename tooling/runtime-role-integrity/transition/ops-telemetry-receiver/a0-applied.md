# Aplicación de A0 en Referidos OPS

El 5 de diciembre de 2026, a las 20:08:51 de Guayaquil, Supabase CLI 3.4.0 terminó de aplicar `20261205_000047_ops_telemetry_mutator_rpc_acl.sql` en `ymhaveuksdzlfuecvkmx`. El archivo versionado reproduce byte por byte el SQL de `81622d4bb4b53804d68571ad84a321536c7b1552`. Su SHA-256 es `73d3600933e5d69e552da956048138de363ba39bc569dbdc09196979847d17f2`. [Migración aplicada](../../../../apps/referidos-ops/supabase/migrations/20261205_000047_ops_telemetry_mutator_rpc_acl.sql) · [Candidato aprobado](mutation-acl.sql)

## Preflight y ejecución

- Las lecturas SQL se hicieron como `supabase_read_only_user` con `transaction_read_only=on` en PostgreSQL 17.6. El preflight inmediato coincidió con las firmas, propietarios, huellas y permisos aprobados. El historial y los catálogos observados tenían cero bloqueos de escritura de otras sesiones.
- La CLI autenticada resolvió explícitamente `referidos-ops (ymhaveuksdzlfuecvkmx)` y abrió la conexión SQL de gestión con la sesión existente. El workdir ignorado y sin vínculo contenía 31 archivos correspondientes a versiones registradas, incluido el original archivado de `20260415`, y un único archivo pendiente para A0.
- El dry-run enumeró únicamente A0, con listas vacías de roles y semillas. Una sola ejecución de `supabase db push` con destino explícito y `--skip-vault` reportó ese archivo aplicado. La lectura posterior identificó una sola versión nueva y comprobó las huellas del historial de las 31 anteriores. `000044`, `000045` y `000046` siguen pendientes. [Migrador de Supabase](https://supabase.com/docs/guides/deployment/database-migrations)

## Permisos verificados

| Identidad | Antes | Después |
| --- | --- | --- |
| `PUBLIC`, concesión directa | 7 de 7 | 0 de 7 |
| `anon`, efectivo | 7 de 7 | 0 de 7 |
| `authenticated`, efectivo | 7 de 7 | 0 de 7 |
| `service_role`, explícito y efectivo | 7 de 7 | 7 de 7 |
| `postgres`, propietario | 7 de 7 | 7 de 7 |

Las siete firmas comprenden ingestión, rollover, purga y las dos sobrecargas de cada auxiliar de escritura de la proyección DLQ. Las definiciones, propietarios, atributo `SECURITY DEFINER` y huellas SHA-256 de las siete coinciden con la captura previa. Las tres RPC de lectura de DLQ conservan sus definiciones y ACL. No se observaron concesiones explícitas a otros roles en las firmas revisadas. [Inventario de firmas y huellas](evidence.json)

El historial contiene los tres fragmentos de A0. Se cotejaron la posición, los bytes UTF-8 y el SHA-256 de cada fragmento sin sus delimitadores externos, tal como los registra el migrador.

| Posición | Bytes | SHA-256 |
| --- | ---: | --- |
| 1 | 111 | `314c9267e9c305150862f90baf3762c9431d31625590feac270576170710b60b` |
| 2 | 35 | `e28b8258f479f65439e7fcc920e3222482c861eaa837c069822b6ec86da536ab` |
| 3 | 3298 | `446e4a1f52d2cc56135f4110a1f99a20a44de1db2eb12ba1aee541fdd675c168` |

## Consumidores y observación

- El receptor `ops-telemetry-ingest` permaneció activo en v34, con JWT del gateway deshabilitado y bundle `2cfed2255df046779bb68a6dbdaac67bc53706ea33c27822f3bad54a62f3ba41`. Su código cotejado usa un cliente de servidor para llamar a la RPC. Los metadatos previos confirmaron URL canónica de OPS, credencial administrada de servicio, token configurado y lista de admisión esperada. Las cuatro horas previas contenían tres POST HTTP 200 al receptor y tres POST HTTP 200 a su RPC en el gateway de datos, medidos por separado. La consulta agregada de las 20:09 a las 20:15 de Guayaquil devolvió cero llamadas nuevas observadas en esas rutas. La evidencia posterior de ingestión se limita al despliegue y al permiso efectivo de servicio. [Consultas de logs de Supabase](https://supabase.com/docs/guides/observability/advanced-log-filtering)
- `ops_telemetry_rollover_q15m` (ID 1) y `ops_telemetry_purge_daily` (ID 3) conservaron sus horarios, comandos, estado activo y propietario `postgres`. Cada uno tenía cinco ejecuciones ordinarias exitosas en la captura previa, sin errores de permisos. A las 20:15 de Guayaquil, el primer rollover ordinario posterior a A0 terminó con estado `succeeded` y sin error de permisos. La última purga observada fue la de las 00:00 del mismo día y también terminó con estado `succeeded`. La primera purga posterior a A0 queda pendiente de observación.

## Estado restante

A0 endurece el acceso directo a las mutaciones de telemetría. El comportamiento del receptor, la acreditación de entregas por evento y las ACL de lectura de DLQ quedan bajo las fases A1 y B. Cualquier fase posterior requiere su autorización propia y un plan de migrador aislado. Para una versión pendiente anterior a `20261205`, el plan debe verificar explícitamente el orden y la única versión autorizada. [Procedimiento de intervención](README.md)
