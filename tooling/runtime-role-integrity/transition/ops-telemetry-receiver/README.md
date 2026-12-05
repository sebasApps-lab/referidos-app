# Candidato local de ingestión de telemetría en OPS

**GO técnico para solicitar el cierre de RPC mutadoras (A0). NO-GO para activar todavía la ingestión corregida (A1) o cerrar las lecturas de DLQ (B).** El destino de los cambios de receptor es Referidos OPS `ymhaveuksdzlfuecvkmx`. Cada protección adicional en un emisor y la recuperación de su cola requieren una autorización propia.

## Estado observado

El 5 de diciembre de 2026, a las 15:03 de Guayaquil, el historial y el catálogo se consultaron como `supabase_read_only_user` con `transaction_read_only=on`. La API de gestión identificó el mismo proyecto y reportó `ops-telemetry-ingest` activo, versión **34**, `verify_jwt=false`, sin import map y bundle SHA-256 `2cfed2255df046779bb68a6dbdaac67bc53706ea33c27822f3bad54a62f3ba41`. Las fuentes recuperadas y sus dependencias tienen huellas independientes. [Evidencia y huellas](evidence.json) · [Metadatos de Edge](https://supabase.com/docs/reference/api/v1-list-all-functions)

La huella de `OPS_TELEMETRY_ALLOWED_SOURCE_REFS` coincide con los tres refs públicos de DEV, STAGING y PROD. OPS tiene configurados el token compartido y un límite de lote. El receptor comprueba el ref y el token sin vincular esa credencial a un entorno. La comparación posterior con STAGING y PROD acredita sus valores configurados mediante los metadatos de Supabase. [Variables de Edge](https://supabase.com/docs/guides/functions/secrets)

| Objeto en OPS | Evidencia |
| --- | --- |
| `20261128_000046` | Cero entradas por versión `20261128` o nombre exacto. La función de sincronización existe, pero su trigger no está instalado en la DLQ. |
| Resumen, grupos y detalle de DLQ | Las tres RPC son `SECURITY DEFINER` de `postgres`. Los cuatro permisos comprobados, `PUBLIC`, `anon`, `authenticated` y `service_role`, están habilitados. |
| Auxiliares mutadores de proyección | Existen dos sobrecargas de `upsert_row` y dos de `remove_row`. Las cuatro tienen los mismos permisos efectivos y carecen de una comprobación interna del solicitante. Las sobrecargas con dos tamaños son las que usa `000046`. |

La captura privada del esquema efectivo contiene las seis tablas de telemetría, definiciones, ACL, RLS y retención. Sintetiza el estado de OPS sin copiar eventos ni valores de secretos. Los originales se conservan en `.android-local/ops-telemetry-candidate-private/` y `.android-local/ops-outbox-readonly-0bd4554/`. [Consultas de captura](capture-catalog.read-only.sql) · [Dependencia de DLQ](capture-dlq-helper.read-only.sql)

## Candidato y permisos

| Archivo | Alcance |
| --- | --- |
| `mutation-acl.sql` | A0. Retira acceso cliente a las siete firmas mutadoras ya identificadas. Verifica huellas, propietarios, ausencia de sobrecargas nuevas y permisos efectivos antes de finalizar. El receptor activo conserva su contrato, su cuerpo y su vía de máquina. |
| `receiver.sql` | Conserva la firma y los defaults de la RPC activa. Califica referencias, conserva la clave global, registra una huella sólo para aceptaciones nuevas y consulta bajo bloqueo antes de reconocer un duplicado. Las colisiones preservan la identidad previa. Una clave sin evidencia suficiente produce `unresolved`. La DLQ conserva sólo metadatos por ítem y los fallos transaccionales quedan sin acuse. El SQL valida huellas y cierra ingestión, rollover, purga y las cuatro sobrecargas auxiliares a roles cliente. Conserva propietario y rol de servicio. |
| `edge-candidate/index.ts` | Conserva el contrato JSON para aceptaciones, duplicados y rechazos. `unresolved_count` hace visible la incertidumbre y esas claves quedan fuera de ambos conjuntos de acuses. `processed_rows` cuenta resultados conocidos. El adaptador tampoco requiere que la RPC antigua emita el estado nuevo. |
| `20261128_000046` | Aplicar el archivo existente por su versión real, una vez acreditado el proxy de cada entorno. Restaura el trigger y recompone la proyección sin cambiar las filas DLQ. El cierre de la RPC de detalle requiere comprobar los proxies antes de aplicar. |
| `dlq-panel-acl.sql` | Cierra las tres lecturas a roles cliente después de verificar los proxies. El detalle ya cerrado por `000046` conserva el acceso de servicio. Las firmas, definiciones y respuestas de lectura permanecen iguales. La transacción aborta ante firmas nuevas, huellas distintas o permisos heredados de cliente. |

[ACL mutadoras](mutation-acl.sql) · [Candidato SQL](receiver.sql) · [Candidato Edge](edge-candidate/index.ts) · [ACL del panel](dlq-panel-acl.sql) · [Migración versionada 000046](../../../../apps/referidos-ops/supabase/migrations/20261128_000046_ops_telemetry_dlq_aggregate_and_rpc_security.sql)

PWA y Android llaman a `ops-telemetry-admin-proxy`. El proxy activo de STAGING y PROD valida el usuario con Auth y comprueba `usuarios.role=admin` antes de usar un cliente de OPS independiente de la sesión de usuario. Ese cliente usa `SUPPORT_OPS_SECRET_KEY`. Su digest coincide con `SUPABASE_SERVICE_ROLE_KEY` de Referidos OPS en ambos entornos y el destino coincide con OPS. Esto acredita la identidad configurada y la ruta de código. PostgreSQL local acredita el permiso de ese rol tras el cierre. Falta acreditar que las dos versiones activas reciben la credencial y ejecutan con ella una lectura protegida. DEV ya lo acreditó en una ventana anterior y debe comprobar que esa evidencia sigue vigente. El 401 ES256 observado en STAGING bloqueó la prueba antes del handler. La rotación y los controles de dispositivo del personal siguen en su intervención independiente. [Servicio PWA](../../../../apps/referidos-app/src/admin/dashboard/services/opsTelemetryDlqService.js) · [Cliente Android](../../../../apps/referidos-android/src/features/admin/components/TelemetryDlqData.ts) · [Prueba de rol protegida](../../../../docs/versioning/ops-support-role-diagnostic-staging.md)

## Compatibilidad de los emisores

El código archivado de DEV v39 considera fallida toda clave ausente en `accepted_source_event_keys`, aun ante HTTP 200. Con el mismo acuse de prueba, v39 marcó `failed` con `not_acked_by_ops_ingest` y el candidato conservó la clave `unresolved` en `sending`, sin reintentar por envejecimiento. El código anterior además puede alcanzar `dead` o fallar al persistir esa transición. Cambiar el código HTTP no crea un estado seguro en ese consumidor. Un acuse falso podría cerrar en origen un evento que OPS no puede acreditar. [Pruebas de compatibilidad](receipt-compatibility.test.mjs)

El 5 de diciembre de 2026 ambos proyectos devolvieron los siguientes metadatos por la API de gestión. Los paquetes se descargaron por slug y se cotejaron por bytes. Las consultas de los dos catálogos se hicieron como `supabase_read_only_user` con `transaction_read_only=on`.

| Entorno | Despachador activo | Proxy activo |
| --- | --- | --- |
| STAGING `iegjfeaadayfvqockwov` | v7, JWT deshabilitado, bundle `e891065c…546ad5`. La fuente y `_shared/support.ts` coinciden exactamente con DEV v39 archivado. | v1, JWT habilitado, bundle `3be61037…229fd8`. La fuente y `_shared/support.ts` coinciden con PROD por bytes. |
| PROD `ztcsrfwvjgqnmhnlpeye` | v7, JWT deshabilitado. Mismo bundle, fuente y dependencia que STAGING. | v1, JWT habilitado. Mismo bundle, fuente y dependencia que STAGING. |

Para un acuse parcial, v7 pasa las claves confirmadas a `sent` y trata las demás como `failed`, aunque el resultado de OPS sea desconocido. Puede devolver HTTP 200 con contadores de acuse aunque falle una actualización local. A partir del octavo intento trata de pasar a `dead` con `next_retry_at=NULL`. Ambos catálogos conservan esa columna como `NOT NULL` y la RPC anterior reclama `failed` vencidos y recupera `sending` obsoletos, sin barrera `dispatch_eligible`. Los dos ejecutan el mismo código de la prueba aprobada de v39, por lo que el resultado local de `unresolved` se aplica a su contrato. El adaptador conserva el formato de los acuses conocidos. Activar el resultado `unresolved` requiere proteger a los emisores para evitar reintentos sin evidencia y cierres terminales incorrectos. [Huellas completas y catálogo](evidence.json) · [Copia histórica DEV](../../dev-edge/evidence/dev-ec50613/files/package/restore/ops-telemetry-sync-dispatch/supabase/functions/ops-telemetry-sync-dispatch/index.ts.txt)

Los digest SHA-256 que entrega la CLI se compararon únicamente en memoria. Los dos `OPS_TELEMETRY_SHARED_TOKEN` coinciden con el configurado en OPS. También coinciden el ref de origen, entorno y URL canónica del receptor. Se guardaron sólo booleanos y huellas de código. Esto acredita la igualdad de valores configurados. Una entrega controlada es necesaria para acreditar la carga efectiva de configuración, el acuse y su persistencia en el flujo real. [Referencia CLI de metadatos de configuración](https://supabase.com/docs/reference/cli/supabase-config#supabase-secrets-list)

## Transición futura a credenciales de origen

La separación es viable por etapas si se confirma el contrato de los emisores. Aprovisionar una credencial aleatoria independiente por origen. Hacer que el receptor resuelva la identidad autorizada desde la credencial y exija coincidencia de ref y entorno antes de invocar SQL. El mismo encabezado `x-ops-telemetry-token` permite conservar el contrato HTTP de los emisores que ya lo usan. Durante el solapamiento, el token anterior sólo se admite para un conjunto explícito y temporal de orígenes aún pendientes. La autenticación nueva nunca usa el token legado como fallback ante un ref incorrecto.

El receptor dual debe estar activo y acreditado por ruta antes de migrar al primer emisor. Después, cambiar un entorno por vez, observar acuses y persistencia, drenar trabajadores previos y retirar ese origen de la vía legada. Eliminar el token compartido sólo cuando los tres estén acreditados. El camino legado conserva el riesgo de suplantación entre orígenes mientras esté habilitado. Las credenciales de cron del lado emisor siguen siendo independientes del token de ingestión. Un fallo posterior requiere corregir hacia adelante o volver a un receptor compatible que preserve las retiradas ya confirmadas. El diseño requiere aprobaciones separadas para OPS y cada runtime y una fecha límite de solapamiento. No se incorporó esta transición al candidato.

## Validación local

PostgreSQL **17.6** aislado, con el esquema efectivo capturado, reprodujo la ambigüedad activa. La prueba del candidato cubrió lotes mixtos, idempotencia, colisiones, persistencia, concurrencia, retención, acceso de servicio y denegación de cliente. Las definiciones de los auxiliares se reconstruyeron por separado desde los extractos históricos y se cotejaron por SHA-256 con OPS. El ensayo usó `000046` intacto y comprobó la proyección tras INSERT, UPDATE y DELETE, la huella de las filas DLQ antes y después de la reconstrucción y las tres lecturas con rol de servicio tras el cierre. Los emisores sintéticos ejercitan el handler y PostgreSQL mediante un transporte de prueba. El ensayo no ejecuta PostgREST, el gateway alojado ni pg_cron. [Runner PostgreSQL 17.6](test-local.mjs) · [Pruebas SQL](receiver.test.sql) · [Pruebas de proyección](../../../versioning/sql/ops-dlq-aggregate-and-rpc-security.test.sql)

```powershell
node tooling/runtime-role-integrity/transition/ops-telemetry-receiver/prepare-edge.mjs $fuentesOpsPrivadas $paqueteIgnoradoNuevo
node tooling/runtime-role-integrity/transition/ops-telemetry-receiver/test-local.mjs $catalogoPrivado $fuentesOpsPrivadas
node --test tooling/runtime-role-integrity/transition/ops-telemetry-receiver/receipt-compatibility.test.mjs
```

El generador comprueba las huellas de las fuentes de referencia y crea un workdir aislado para un solo slug con la configuración JWT observada. `SHA256.json` identifica la versión de origen y todos los archivos del candidato. Si cambian la versión alojada, la huella o la configuración, verificar y volver a sellar el paquete antes de una ventana.

Se ejecutó la regresión nueva contra PostgreSQL 17.6. Confirmó el cierre de las siete firmas, la reversión atómica ante un permiso de cliente heredado en el esquema de prueba y la conservación de los cuerpos, las lecturas y el acceso de las identidades de máquina y cron. También confirmó que A1 puede aplicarse sobre A0, aceptar un evento sintético y mantener las revocaciones con `000046` pendiente. Las fuentes activas de STAGING y PROD se compararon con la prueba de compatibilidad ya aprobada.

```powershell
node tooling/runtime-role-integrity/transition/ops-telemetry-receiver/test-local.mjs $catalogoPrivado $fuentesOpsPrivadas --mutation-acl-only
```

## Procedimiento de intervención y recuperación

### Registro de cada fase

1. Tras autorizar el acceso, comparar el historial completo de OPS con el checkout revisado. Preparar cada SQL nuevo en `apps/referidos-ops/supabase/migrations/` con timestamps únicos posteriores al máximo confirmado y nombres distintos para A0, A1 y cierre del panel. Conservar los bytes revisados y dejar la transacción al migrador. El histórico `20260415` y el archivo pendiente `20261128` conservan sus versiones originales.
2. Usar un workdir aislado que contenga las versiones ya conciliadas con OPS más únicamente la fase autorizada. El plan debe enumerar sólo la versión aprobada. Si B incorpora `20261128` después de una versión más nueva, repetir el plan con `--include-all` exclusivamente sobre este manifiesto aislado. Mantener ese mismo alcance al aplicar. Detener la ventana ante faltantes, discrepancias o cualquier pendiente ajeno, incluidos `000044` y `000045`. Después de una aplicación autorizada, verificar nombre, versión y huellas de los fragmentos registrados. [Migrador Supabase](https://supabase.com/docs/reference/cli/supabase-db-remote#supabase-db-push)

```powershell
supabase db push --remote=ymhaveuksdzlfuecvkmx --workdir "$migracionAislada" --skip-vault --dry-run
# Tras autorizar la escritura y aprobar el plan exacto
supabase db push --remote=ymhaveuksdzlfuecvkmx --workdir "$migracionAislada" --skip-vault
```

### A. Ingestión y RPC de máquina

1. **A0, cerrar mutaciones directas.** Con autorización de escritura SQL sólo en OPS, renovar el catálogo de las siete firmas y constatar que el receptor usa su cliente servidor, que los dos cron conservan el propietario acreditado y que los auxiliares son de servidor. Verificar hashes del receptor y del SQL, permisos de operador y ausencia de activaciones simultáneas. Aplicar `mutation-acl.sql` en la transacción del migrador. Confirmar `PUBLIC`, `anon` y `authenticated` denegados en las siete firmas, servicio y propietario autorizados y definiciones intactas. Revisar la evolución de errores de las rutas de máquina mediante evidencia autorizada. A0 se puede autorizar de forma independiente. Su efecto es de permisos, mientras los defectos de ingestión y los permisos públicos de lectura ya observados siguen pendientes.
2. **A1, preparar emisores y drenaje.** Para cada origen, acreditar un despachador con manejo de acuse parcial y persistencia duradera. Debe retener el resultado desconocido y evitar el reclamo automático por antigüedad, incluido el fallo de persistencia después de un acuse. Preparar protección por entorno sobre la combinación real de Edge y RPC, con autorizaciones independientes para sus cambios. Si queda un emisor incompatible, mantener A1 detenido hasta corregirlo o bloquear de forma acreditada su despacho y conservar su cola durante una ventana autorizada. Pausar cron por sí solo no cubre solicitudes del panel ni operaciones ya admitidas. El piloto observó V1 durante 73,9 segundos después de V2 en una región, por lo que exige evidencia por ruta y versión. [Barrera y recuperación del outbox](../outbox-retry/standalone-dev.md)
3. **A1, activar en OPS.** Instalar sólo el adaptador Edge revisado de `ops-telemetry-ingest` con la configuración alojada `verify_jwt=false`. El adaptador conserva el formato de resultados conocidos. Acreditar la versión por huella, la convergencia de solicitudes por ruta y los emisores protegidos antes de la migración `receiver.sql`. Aplicar su SQL aislado y verificar la función, el registro idempotente y la ACL conservada tras el commit. Abortar ante deriva de firma o huella, bloqueo de tablas, aumento inesperado de reintentos, pérdida de acuse o escrituras inesperadas. Usar una entrega sintética única y autorizada por separado. Revisar evidencia de ambos extremos antes de reanudar y mantener retenido el histórico. A1 puede completarse antes de B. El JWT del proxy de STAGING sólo condiciona B.

```powershell
# Tras autorizar A1 y verificar el paquete sellado en el preflight
supabase functions deploy ops-telemetry-ingest --remote=ymhaveuksdzlfuecvkmx --workdir "$paqueteEdgeOps" --no-verify-jwt
```

### B. Agregados y lecturas de DLQ

1. **Acreditar los tres proxies.** Reconfirmar versiones y destino. Solicitar autorización independiente para una lectura activa con la credencial existente del proxy en cada entorno. Usar una operación mínima sobre un recurso de OPS cuya ACL haya confirmado acceso exclusivo de servicio, como el `HEAD` protegido de la prueba anterior. Registrar únicamente entorno, resultado y rol confirmado. Comprobar también rechazo sin JWT y con perfil no administrador y la línea base del panel. Si STAGING sigue fallando antes del handler o un proxy no se acredita, detener B. Cualquier cambio temporal de código o JWT tiene su propia revisión y autorización. [Procedimiento de diagnóstico](../../../../docs/versioning/ops-support-role-diagnostic-staging.md)
2. **Aplicar `000046` intacta.** Verificar que sigue pendiente, comprobar cero grupos ambiguos y elegir una ventana que soporte el bloqueo de DLQ y su proyección. Releer trigger, diferencias de proyección y permisos del detalle. Tras acreditar también la lectura legítima del detalle, aplicar como siguiente versión `dlq-panel-acl.sql` y confirmar las tres RPC con `service_role`, denegación efectiva a roles cliente y la línea base del panel. [Validación de 000046](../../../../docs/versioning/ops-000046-dlq-validation.md)

### Puntos de recuperación

- Ante fallo o respuesta de gestión incierta, consultar versión activa, catálogo y registro de migraciones antes de decidir. Un fallo antes del commit debe dejar la fase sin cambios. Conservar las revocaciones ya confirmadas. Revisar hacia adelante cualquier ACL o consumidor legítimo inesperado.
- Con el SQL A1 aún pendiente, el paquete original de Edge permite recuperar el adaptador si cambió. Tras confirmar A1, mantener las colas retenidas ante un fallo y recuperar con un Edge cuyo contrato ya contemple `unresolved`. Conservar las claves y los intentos confirmados. Si falla B, mantener la DLQ y recuperar el panel por el acceso servidor acreditado. Las ACL endurecidas permanecen vigentes.
- La ejecución de A0, los cambios de OPS de A1, la protección de emisores, la prueba sintética de extremo a extremo y la intervención B son autorizaciones distintas. Las rotaciones por entorno siguen en una fase independiente.
