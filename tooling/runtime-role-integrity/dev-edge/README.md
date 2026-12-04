# Paquete local para la intervención de DEV

El paquete reúne la [migración candidata](../migration/20261202000001_runtime_usuario_authority.sql) y 45 reemplazos de Edge para `btvrtxdizqsqrzdsgvsj`. Combina las versiones activas de la captura histórica con el [complemento de los handlers de tickets](evidence/ticket-app-cache/). La [matriz del paquete](manifest.json) fija por función la versión observada, el JWT del gateway, la huella del bundle alojado, los bytes de restauración y los cambios exactos del candidato.

## Funciones que requieren reemplazo

| Funciones | Motivo |
| --- | --- |
| Los 36 handlers con razón `staff-authorization:…` | Sus ramas de personal acceden a datos u operaciones privilegiadas. Validan Auth, sesión, estado, rol y rotación antes de ese acceso. Las ramas de máquina conservan sus controles y la creación de tickets por su titular conserva su contrato. |
| `set-password` | Pide el cambio a Auth como el usuario. Confirma en SQL sólo un éxito comprobado para la misma identidad y generación de rotación. Conserva el payload de la PWA. |
| `validate-registration`, `delete-account` | Acotan las escrituras de activación y borrado a la identidad de Auth. La activación respeta el rol y estado vigentes. |
| `session-register`, `session-list`, `session-revoke`, `session-revoke-all` | Sus cuatro bundles importan el autenticador de sesión. La variante activa introducía un fallback ante rechazo de Auth. El candidato usa sólo el cliente del proyecto configurado y exige coincidencia entre Auth y el sujeto. Conserva el contrato de registro y revocación. |
| `support-anon-categories` | Lee el catálogo local para público anónimo y resuelve alias con una RPC estable y de sólo lectura. La actualización de caché usa el cron existente o el despacho autorizado. |
| `support-create-anon-thread` | Comparte el resolutor de sólo lectura con `support-create-thread` y `support-create-irregular-thread`. Los tres abren tickets usando los alias guardados o su fallback local. |

Cada paquete conserva su copia específica de `_shared/support.ts` o `_shared/session.ts`. Las dos entradas de proxy que difieren de Git se parchean sobre las fuentes de DEV. La lista de acciones de DLQ se conserva sin el diagnóstico pendiente. `versioning-deploy-callback`, `versioning-runtime-migrations`, `obs-ingest`, `obs-release-sync` y las rutas de seguimiento de tickets siguen usando sus bundles activos.

## Generación y verificación

El [respaldo histórico de revisión](evidence/dev-ec50613/) contiene 44 paquetes y sus originales. Extraer su captura con el verificador y pasar el directorio `capture/` al generador actual. Esa captura usa `snapshot.json` y un directorio por función, con `<slug>/index.ts` y sus módulos `_shared/` tal como se recuperaron. El generador añade el complemento de tickets, comprueba las dependencias locales y verifica todas las huellas antes de escribir. La revisión histórica se puede reconstruir con el generador de `b04d8200`.

```powershell
node tooling/runtime-role-integrity/dev-edge/prepare.mjs $captura $paqueteNuevo
node tooling/runtime-role-integrity/dev-edge/prepare.mjs $captura $paqueteNuevo --verify
```

`candidate/<slug>/` y `restore/<slug>/` tienen un `supabase/config.toml` con sólo esa función, su entrypoint y el JWT activo explícito. `sql/` contiene el archivo coordinado. Validar los TOML con Supabase CLI 3.4.0 en una copia de trabajo. La CLI generó `supabase/.temp/cli-latest` durante la validación, por lo que la verificación final usa los paquetes limpios. La huella alojada identifica el bundle anterior en el inventario. Las huellas locales identifican los archivos enviados, y el servicio genera su propio bundle al recibirlos.

El catálogo sigue filtrando la audiencia y usa la caché disponible. Si está vacía, devuelve `categories: []`. El cron `support_macros_cold_sync_3h` de DEV estaba activo con identidad de servicio y la caché contenía macros en audiencia pública. También permanece el despacho de personal autorizado. Las RPC directas de los despachadores de macros y telemetría pierden acceso de cliente. Las seis RPC mutadoras de versionado pierden `PUBLIC` y `anon`. Los administradores autenticados mantienen su autorización existente, sujeta a sesión y rotación.

El ejecutor y el callback de versionado del runtime usan su cliente de servicio para registrar y cerrar ejecuciones. El script de promoción también usa un cliente de administración. Sus permisos SQL se conservan. Las operaciones del proxy en el proyecto OPS mantienen su contrato.

## Validación del complemento de tickets

Pasaron los tres catálogos de PostgreSQL aislado con doble aplicación, 35 pruebas Deno y 19 Node. Las pruebas de tickets cubren caché disponible y vacía, fallos y denegaciones, reutilización y apertura anónima. Deno empaquetó los 45 candidatos y 45 originales. El chequeo de tipos encontró 192 diagnósticos heredados iguales en ambos conjuntos. Supabase CLI validó el TOML nuevo, que conserva JWT habilitado. El [complemento](evidence/ticket-app-cache/) incluye las fuentes y las instrucciones para verificar sus huellas.

## Validación realizada

Resultados del paquete histórico de 44 funciones.

| Comprobación | Resultado |
| --- | --- |
| Manifiesto y configuraciones | 44 candidatos y 44 originales verificados. Supabase CLI 3.4.0 aceptó los 44 TOML. Se conservan 25 funciones con JWT activo y 19 con JWT desactivado. |
| Compilación y tipos | Deno empaquetó los 44 candidatos y las 44 copias de restauración. La comparación de tipos, con la misma resolución de dependencias, encontró los mismos 180 diagnósticos en ambos conjuntos y cero diagnósticos nuevos. El chequeo estricto completo sigue teniendo errores heredados. |
| PostgreSQL real aislado | Pasaron las tres variantes sintéticas con doble aplicación. Se probaron alta de cliente y negocio, estado y rotación del personal, ACL, lecturas de caché y las RPC de solicitud, ejecución y cierre con un despliegue simulado íntegramente en SQL. |
| Transportes sintéticos | 35 pruebas Deno y 13 Node aprobadas. Se ejercitaron los proxies y escritores del paquete, el rechazo previo al acceso privilegiado y el catálogo sin despachos salientes. |
| Lectura alojada en DEV | El catálogo confirmó una RPC de sesión booleana, ejecutable por `authenticated` y apta para GET. Ambos cron afectados usan identidades SQL de servidor. |

## Prueba real posterior con autorización expresa

1. **Verificar el destino y la restauración.** Confirmar en el listado de proyectos el ref DEV explícito. Repetir el cotejo de las 45 versiones, huellas y JWT. Verificar el paquete limpio, guardar la captura y las dos copias por función, y comprobar permisos del operador para SQL y Edge. Comprobar el catálogo, el cron y la versión de migración libre. Si cambia una fuente o su configuración, revisar esa función y regenerar su manifiesto antes de continuar.
2. **Preparar la ventana y la línea base.** Reservar una única intervención y pausar el aprovisionamiento, las pruebas concurrentes y el uso de las operaciones de personal. Identificar una recuperación administrativa por el operador SQL autorizado. Usar cuentas DEV desechables para obtener la línea base de Auth, PWA y Android. Mantener las cuentas normales del entorno fuera de la prueba.
3. **Preparar el registro de SQL.** Integrar el archivo del paquete en un workdir de migraciones con el historial DEV previamente reconciliado. Revisar `supabase db push --dry-run --remote=btvrtxdizqsqrzdsgvsj --workdir <workdir-SQL>`. La única migración pendiente de esa salida debe ser `20261202000001_runtime_usuario_authority.sql`. Resolver cualquier divergencia antes de activar el paquete.
4. **Instalar los controles Edge que funcionan antes del SQL.** Dentro de la misma ventana, activar los 36 handlers de personal, los dos escritores, las cuatro funciones de sesión y el handler anónimo de tickets. Los tres handlers de tickets usan sus alias locales hasta que la migración publique la nueva RPC. Tras cada cambio, consultar versión y JWT real. Usar el workdir exclusivo y el mismo proyecto explícito, por ejemplo `supabase functions deploy <slug> --remote=btvrtxdizqsqrzdsgvsj --workdir <paquete>/candidate/<slug> --use-api`. La copia fija JWT en su TOML. Si el valor alojado difiere de la copia, parar la secuencia.
5. **Aplicar SQL y los dos Edge dependientes.** Aplicar la migración como una sola transacción por el procedimiento autorizado. Contrastar historial, triggers, RLS y ACL antes de continuar. Activar inmediatamente `set-password` y `support-anon-categories` desde sus workdirs. Confirmar la visibilidad y uso autorizado de la confirmación de rotación y del resolutor de caché. Comprobar que el catálogo de tickets resuelve aliases y omite registros caducados sin mutaciones. El cambio de contraseña permanece pausado hasta terminar este paso.
6. **Probar dispositivos y alta.** En PWA y Android, comprobar cliente y negocio con los datos de prueba esperados, registro del dispositivo, edición propia y alta desde Google con una cuenta de prueba. Usar dos dispositivos de una cuenta desechable para demostrar listado, revocación y que el dispositivo revocado pierde acceso. Comprobar recuperación con una nueva sesión legítima. Una respuesta de Auth negativa deja el registro sin completar.
7. **Probar rotación y acceso sensible.** Aprovisionar una cuenta desechable de personal con contraseña temporal. Con sesión registrada, verificar rechazo de acciones internas y de cambios directos de rol y rotación. Probar una contraseña válida, el inicio posterior con esa contraseña y la renovación en el dispositivo actual. Verificar la sesión anterior en un segundo dispositivo. Probar credencial reutilizada, credencial temporal, primera contraseña con Google y la conservación del estado pendiente si Auth rechaza el cambio. Confirmar que la misma operación de personal sobre un recurso de prueba se admite tras completar la rotación.
8. **Cerrar con evidencia.** Comprobar las ACL de versionado por catálogo y probar las lecturas del catálogo anónimo y su actualización programada desde el runtime. Usar operaciones de personal internas de DEV, como una consulta de soporte de una cuenta desechable, para acreditar el acceso positivo. El resultado se registra con versiones, estados HTTP y booleanos. Las promociones, publicaciones y operaciones de OPS requieren autorizaciones propias.

## Recuperación ante fallos

- Ante un error de despliegue o una respuesta perdida, consultar primero la función activa y su JWT. Confirmar el historial de SQL y sus ACL antes de reintentar. Si SQL abortó, conservar la pausa y resolver la causa. Si SQL se confirmó, terminar la secuencia con los candidatos verificados antes de reabrir las operaciones.
- La copia `restore/<slug>` permite recuperar el código y TOML originales para revisar o reconstruir el contrato. Una restauración que vuelva a dejar una operación sensible sin control requiere mantenerla fuera de servicio y revisión expresa. Conservar las protecciones SQL y hacer una corrección hacia adelante o usar una copia con protección equivalente.
- Si el resultado de Auth se pierde, comprobar el estado de la obligación y recuperar una sesión legítima. Una confirmación SQL puede repetir la misma generación. Un resultado de Auth desconocido requiere un cambio válido posterior para liberar la obligación. Mantener las verificaciones de dispositivo.

La aceptación local del paquete y la autorización de despliegue son decisiones distintas. PostgreSQL aislado y los transportes sintéticos cubren ACL, RLS, autenticación simulada y denegaciones. La ventana autorizada debe demostrar el comportamiento real de GoTrue, PostgREST, OAuth, la renovación del cliente y el empaquetado de Supabase.
