# Integridad de roles de Referidos App

Intervención coordinada de integridad de roles y rotación de personal, revisada sobre `279c718`. La base conserva los flujos PWA y Android y las variantes del catálogo ya auditadas. Los candidatos SQL y Edge están bajo `tooling/`, fuera de las rutas activas.

La preparación posterior para DEV, con fuentes activas verificadas, está en el [procedimiento del paquete local](dev-edge/README.md).

## Contexto y alcance

OPS registra `0.2.2` como promovida hasta PROD. Los sitios Netlify de STAGING y PROD publican `0.1.7`. Promoción y publicación son pasos deliberadamente distintos del flujo. Ahorrar créditos de Netlify es una explicación plausible de la decisión histórica de dejar `0.2.2` sin publicar. La intención no está confirmada. El parche de autorización SQL puede validarse y aplicarse independientemente de la PWA y del versionado de OPS.

Las cuentas administradoras existentes se aprovisionaron según el procedimiento descrito por el operador. Primero se registró un cliente y luego un operador de confianza actualizó el rol en Supabase. El parche preserva esa operación con una identidad SQL autorizada. También conserva el aprovisionamiento de `soporte`, `dev` y `empleado` desde el backend existente.

## Parche

[`20261202000001_runtime_usuario_authority.sql`](migration/20261202000001_runtime_usuario_authority.sql)

- El trigger de Auth conserva la sincronización de email, teléfono y nombre. Retira la lectura de `raw_user_meta_data.role`. La confirmación de email existente conserva su sincronización separada.
- El cliente mantiene el INSERT con el rol público exacto `cliente` y estado `active`, o `negocio` y estado `pending`. El INSERT requiere el vínculo a Auth del solicitante y su email real. SQL deriva la marca de confirmación. Los identificadores y el tenant los generan el default y los triggers existentes.
- Una edición de perfil normal no cambia el rol, estado, email, marca de confirmación, identificadores ni tenant. Se preserva la transición inicial desde un perfil heredado sin rol y pendiente únicamente hacia un rol público con estado inicial válido. El esquema de los tres proyectos declara el rol obligatorio, aunque puede existir un perfil heredado con cadena vacía.
- El guard usa la identidad SQL efectiva y el rol de conexión. Cambiar claims o mencionar un rol en los metadatos no habilita el tratamiento de operador. El cliente no puede cambiar `account_status` después del alta. La activación existente desde el servidor conserva su contrato. Un operador SQL confiable conserva la capacidad de gestionar estados y roles.
- El [candidato `set-password`](server/set-password/index.ts) conserva el contrato `POST` y comprueba al usuario en Auth. Si existe un perfil, también exige el dispositivo activo para esa sesión antes de invocar la actualización de Auth con su mismo bearer. Sólo una respuesta válida de Auth para esa identidad autoriza confirmar en SQL. El cliente no puede modificar `must_change_password` ni la versión de la obligación, ni ejecutar la RPC de confirmación. Una reasignación de la obligación invalida las confirmaciones anteriores. La PWA puede reenviar las mismas marcas después de un éxito. El candidato no lee ni compara el hash de contraseña y no depende de qué columnas escribe GoTrue.
- Si se pierde la respuesta de Auth, el backend devuelve un estado indeterminado y deja pendiente la obligación. Ante un fallo transitorio al confirmar SQL tras un éxito de Auth observado, reintenta sólo la confirmación idempotente para el mismo perfil y versión. Si no se puede acreditar, el usuario puede volver a autenticarse y realizar un cambio válido con una contraseña distinta. Una respuesta `same_password` por sí sola no acredita la rotación.
- El parche cierra la escritura directa de dispositivos, conserva su lectura por RLS y reserva la poda al servidor. La retención conserva los registros revocados para que el registro de dispositivos pueda seguir reconociéndolos. También reserva al servidor la gestión y reclamación de la cola de sincronización y el acceso a su configuración.
- Las superficies de personal cubiertas requieren perfil activo, sesión registrada y rotación satisfecha. SQL añade RLS restrictiva a las tablas seleccionadas y protege las comprobaciones `is_admin` e `is_support`. Los [controles Edge](staff-gate/) verifican al usuario con Auth y consultan sesión y perfil con el mismo bearer antes de utilizar credenciales servidor. Conservan el alta pública, el cambio de contraseña y el tráfico de máquina autorizado.
- Los [ajustes de escritores](runtime-writers/) preservan altas y edición legítimas. `validate-registration` sólo activa perfiles propios pendientes, preserva la respuesta de cuentas activas y rechaza estados no elegibles antes de los efectos conocidos. La activación repetida no vuelve a abrir una cuenta bloqueada. `delete-account` acota los cambios al identificador validado en Auth. El autenticador compartido de sesiones sólo usa el proyecto configurado y exige coincidencia entre el usuario verificado y el sujeto.

No se necesita modificar la UI ni implementar una interfaz para crear administradores. PWA y Android siguen enviando el payload de alta existente. El flujo actual de negocio conserva la secuencia de validar el código, crear el perfil pendiente y consumir el código cuando el cliente implementa esa secuencia. El APK histórico puede crear el perfil pendiente sin consumir el código en su flujo. Se mantiene el contrato de activación existente hasta poder cambiarlo de forma coordinada.

## Auditoría de perfiles privilegiados

Lecturas del 2 de diciembre de 2026, hora de Ecuador, en la API de consulta de solo lectura. Cada runtime devolvió `transaction_read_only = on`. [Consulta reproducible](audit-privileged-roles.read-only.sql)

| Runtime | `admin` exacto y activo | `soporte` exacto y activo | `dev`, `empleado`, alias `support`, otros | Revisión manual |
| --- | ---: | ---: | ---: | --- |
| DEV | 1 | 1 | 0 | 1 admin con correo confirmado en Auth y marca de perfil ausente o falsa. |
| STAGING | 1 | 1 | 0 | 1 admin con el mismo tipo de discrepancia. |
| PROD | 1 | 0 | 0 | 1 admin con el mismo tipo de discrepancia. |

Todos los perfiles enumerados enlazan con Auth, sin marca de borrado o bloqueo activo, y pertenecen a un tenant activo. La auditoría tampoco detectó direcciones discrepantes entre Auth y el perfil ni confirmaciones positivas de perfil sin respaldo de Auth. Las cifras acreditan el inventario, sin atribuir cuándo o quién cambió cada rol. El parche deja intactas las marcas de los perfiles existentes.

## Pruebas

Desde la raíz del repositorio en PowerShell, con PostgreSQL 18 y Node disponibles, los comandos son los siguientes.

```powershell
& ./tooling/runtime-role-integrity/tests/run-local.ps1
node tooling/runtime-role-integrity/tests/run-ops.mjs
```

El runner de Deno usa la dependencia instalada del repositorio. En un worktree sin dependencias propias, `RUNTIME_ROLE_DENO_LAUNCHER` puede apuntar al archivo `node_modules/deno/bin.cjs` de otro checkout local.

El runner SQL crea un PostgreSQL efímero en loopback, verifica que el directorio de datos es el del clúster de prueba y usa tres bases sintéticas. El fixture importa migraciones existentes de sesiones y tenant y reproduce los permisos amplios de dispositivos en DEV, la sincronización de rol desde Auth de STAGING/PROD y las rutas servidor relevantes. Las pruebas no usan bases alojadas. El runner OPS usa el candidato endurecido aislado y simula JWT, Auth, RLS y OPS. No habilita red ni acceso a variables de entorno en el código probado.

**Cobertura y entorno.** PostgreSQL real usa fixtures de DEV, STAGING y PROD y dos aplicaciones del parche por fixture. Deno y Node prueban las rutas Edge con transportes simulados. Docker local no estuvo accesible y no hubo servicios GoTrue/PostgREST locales. Las pruebas de OAuth, escritura de credenciales y respuestas HTTP no sustituyen una validación de extremo a extremo con esos servicios.

**Resultado observado.** PostgreSQL 18.7 pasó en los tres fixtures, incluidos los SELECT de preflight antes y después. Pasaron 27 pruebas Deno de contraseña y proxy, otras 8 del control compartido y 10 pruebas Node de los overlays. Los tres proxies ensayados en el overlay hicieron cero llamadas salientes a OPS ante una sesión inactiva o rotación pendiente.

| Área | Cobertura |
| --- | --- |
| PWA y Android | INSERT histórico de cliente y negocio, perfil editable, identidad y email de Auth, tenant predeterminado, reanudación heredada. |
| Autoridad | Rechazo de roles no públicos en el alta, alteración de rol y estado tras el alta, edición de identidad o tenant, escritura de rol desde Auth, y bloqueo de un cambio de autoridad desde un definer llamado por el cliente. |
| Operador y servidor | Promoción manual y persistencia tras sincronizar Auth, alta de personal, alta autorizada de negocio y activación por el backend existente. |
| Sesiones | Sesión exacta activa, revocada, ausente o de otro usuario, bloqueo de DML de dispositivos desde cliente y retención servidor. |
| Rotación | SQL deniega la escritura propia y la confirmación directa, conserva la marca ante cambios internos, invalida confirmaciones antiguas y permite repetir la confirmación vigente. Se ensayaron fallo y rollback, compatibilidad de la escritura histórica y acceso sensible antes y después. El handler simulado cubre contraseña temporal, Google, reutilización, nonce, contraseña actual y respuestas perdidas. |
| OPS | Suite de 19 pruebas, incluidas 3 nuevas sobre perfiles no admin o ambiguos, metadatos manipulables y pérdida del rol entre dos llamadas. Los rechazos e intentos de usar metadatos no llaman a OPS. |

### Identidades SQL comprobadas

| Ruta sintética | `session_user` | `current_user` | `current_setting('role')` |
| --- | --- | --- | --- |
| Cliente por PostgREST | `authenticator` | `authenticated` | `authenticated` |
| Cliente a través de un definer de postgres | `authenticator` | `postgres` | `authenticated` |
| Edge de servicio por PostgREST | `authenticator` | `service_role` | `service_role` |
| Conexión de Auth | `supabase_auth_admin` | `supabase_auth_admin` | `none` |
| Conexión de Auth dentro del definer | `supabase_auth_admin` | `postgres` | `none` |
| Operador SQL | `postgres` | `postgres` | `none` |

La prueba ejecuta `SET SESSION AUTHORIZATION` y `SET ROLE` en PostgreSQL. El usuario autenticado mantiene el rol solicitado al entrar en un definer. El guard usa esa señal junto con el rol efectivo. El catálogo de DEV debe confirmar los propietarios y el contexto de las funciones reales.

### Contrato de alta revisado

- PWA envía `id_auth`, `email`, `role`, `account_status` y, para cliente, `nombre` y `telefono`. Android también envía identidad, rol y estado, el nombre inicial y el teléfono cuando corresponde. Se ensayó la creación y el retorno de las columnas del perfil bajo el JWT y la sesión propia.
- El tenant y los identificadores se generan en la base. Auth confirma correo y sincroniza los metadatos de perfil. Probar en DEV alta, registro del dispositivo, reanudación, visibilidad desde PostgREST y renovación o salida de sesión después de cambiar la contraseña.
- La prueba sintética cubre promoción manual, aprovisionamiento de personal y activación por el escritor de servidor. Probar en DEV el Edge real y la invitación con PWA y Android actuales. Identificar las versiones históricas de Android que sigan en uso y validar su flujo de negocio.

## Riesgos residuales y dependencias

- El fixture prueba los contratos SQL y los payloads de las apps. Una prueba futura en DEV debe cubrir el recorrido de PWA y Android con Auth/PostgREST, además del contrato de Edge que ejecuta la activación.
- La activación en Edge usa credenciales servidor. El parche urgente conserva ese comportamiento, incluido el legado de Android. Exigir una invitación consumida en el INSERT o en la escritura final de estado rompería flujos heredados. También podría dejar sucursal y dirección activadas si el último paso falla. Como cambio posterior, mover la comprobación de la invitación y las transiciones de cuenta, sucursal y dirección a una operación servidor atómica, con compatibilidad explícita para perfiles anteriores. Revisar también la reactivación mediada por Edge de cuentas bloqueadas.
- **Bloqueante antes de aplicar.** Verificar versión y ajustes de Auth, reproducir cambio válido y reutilización, reautenticación y renovación de sesiones. Upstream distingue el recálculo del hash de la rotación. El candidato usa la respuesta del API de usuario, cuya política puede exigir `current_password` o nonce. Si DEV exige uno de esos campos para la sesión de personal en uso y la PWA sólo envía `password`, preparar la adaptación correspondiente antes de aplicar. Verificar también el login por correo tras crear contraseña desde Google. [Seguridad de contraseñas](https://supabase.com/docs/guides/auth/password-security) · [Operación de Auth documentada](https://supabase.com/docs/reference/javascript/auth-updateuser) · [Mantenimiento de hash en GoTrue](https://github.com/supabase/auth/blob/master/internal/api/token.go)
- **Alto.** La confirmación SQL y Auth son operaciones separadas. Rige el cierre seguro ante resultados desconocidos. Las reemisiones manuales de contraseñas temporales deben coordinarse sin un cambio de usuario simultáneo y dejar nuevamente la obligación activa. Los cambios directos desde Auth o un APK que no usa `set-password` cambian la credencial sin confirmar la obligación de la app. Para completarla, el personal necesita establecer una sesión legítima, registrar su dispositivo y efectuar el cambio por la ruta coordinada. Validar la salida de recuperación en DEV.
- **Alto.** Cotejar los handlers renderizados contra cada función activa de DEV y su JWT. Las rutas humanas directas de OPS usan otro proyecto y quedan fuera de esta intervención. También quedan fuera la ventana del proxy DLQ y los cambios de configuración JWT. No declarar cerrado el perímetro completo sin acreditar que el personal de DEV no dispone de rutas directas de OPS equivalentes.
- **Medio, separado del despliegue de roles.** `has_password` sigue siendo un espejo de interfaz. PWA y Android lo escriben después de Auth y onboarding también lo puede inferir de la identidad de correo. Antes de cerrarlo, reemplazar ese escritor y derivar el estado real de Auth con un booleano, sin devolver hashes. La rotación corregida sí lo actualiza con evidencia de Auth.
- **Medio, separado del despliegue de roles.** `verification_status`, los datos reflejados de MFA y los indicadores de PIN o biometría participan en interfaz y navegación. Los clientes los escriben directamente. La verificación de seguridad debe consultar confirmación de Auth, factores verificados y AAL del JWT validado. Los estados de avance y las preferencias locales preservan su contrato actual.
- Las funciones administrativas activas pueden requerir el rol `admin` sin cotejar `account_status` en todas las rutas. Si se suspende una cuenta privilegiada, comprobar también el mecanismo autorizado de revocación de sesión o retirada de rol.
- El parche no corrige el arranque de los ZIP históricos ni el rechazo ES256 del gateway de STAGING. Tampoco integra las migraciones OPS `000044`, `000045` y `000046`.

## Aplicación futura y recuperación

1. **Preflight DEV ejecutado en solo lectura.** Confirmé `btvrtxdizqsqrzdsgvsj` en el listado de proyectos y en el destino de Edge. PostgreSQL 17.6 devolvió `transaction_read_only = on` con `supabase_read_only_user`. Hay 81 versiones, `20261202000001` libre, objetos base y RLS presentes. DEV conserva la ACL de escritura de dispositivos y los permisos cliente de poda. El trigger de sincronización de perfiles activo en DEV ya omite el rol de metadatos y el de alta automática no aparece activo. El inventario agregado complementario confirmó un admin y un soporte, ambos con cuenta activa y sin obligación pendiente. El Edge `set-password` está activo, v59, `verify_jwt=true`, huella `f19ea5ab6e30c6504f0f6dd1239578705d38ab78a58028c2b4aa26f6a02e0385`, coincide con la versión de Auth Admin ya revisada.
   La ACL de DEV también confirmó EXECUTE para `anon` y `authenticated` en `support_apps_prune_expired`, `ops_sync_upsert_runtime_config` y `ops_sync_claim_outbox`. Se verificó catálogo. No se invocaron esas RPC.
2. **Preflight por cerrar.** `/auth/v1/health` y `/auth/v1/settings` devolvieron 401 sin clave. No consulté el documento de configuración que incluye secretos. Falta acreditar la versión de GoTrue y los ajustes de contraseña actual y reautenticación por una vista segura. Confirmar también los permisos del operador, el catálogo completo de rutas de personal efectivas, funciones y JWT que requieren reemplazo, y los payloads de las versiones PWA y Android en uso. [Consulta de catálogo e historial](preflight-dev.read-only.sql)
3. **Ventana DEV posterior, con autorización.** Preparar artefactos del SQL, `set-password`, ajustes de escritores y controles de personal contra las fuentes activas verificadas. Reservar una ventana que impida atender operaciones de personal con una mezcla de Edge antiguas y nuevas. Con esa pausa, aplicar primero SQL y confirmar ACL, RLS y cuenta administradora. Reemplazar Edge en la misma ventana sin tocar JWT, comprobar versiones activas y abrir sólo tras aprobar los recorridos. Probar en cuenta desechable con autorización la contraseña temporal, reutilización, Google, nonce si se exige, renovación de sesión, alta y edición PWA/Android, alta de personal y denegación antes de rotar. Usar un frontend local aprobado si la PWA alojada no arranca. No hace falta publicar en Netlify salvo que se confirme un contrato de cliente incompatible.
4. **STAGING.** Sólo con autorización independiente, repetir el preflight en `iegjfeaadayfvqockwov`. Verificar la misma corrección SQL conservando la protección de dispositivos ya existente. La ventana de diagnóstico DLQ y el caso ES256 se siguen por separado.
5. **PROD.** Tras aprobación específica, aplicar el parche runtime a `ztcsrfwvjgqnmhnlpeye` con preflight y comprobaciones equivalentes. Revisar el riesgo de seguridad directo con prioridad propia. La corrección de una base puede avanzar con la PWA publicada sin cambiar, una vez acreditado su contrato.
6. **Fallo o respuesta perdida.** Leer historial y catálogo antes de reintentar. Si SQL abortó, conservar la pausa y corregir el bloqueo antes de reemplazar Edge. Si SQL se confirmó pero Edge quedó incompleto, mantener el bloqueo y completar o restaurar sólo a un Edge de respaldo con un control equivalente. Evitar restaurar el Edge que usa Auth Admin como recuperación rutinaria. Ante pérdida de respuesta de cambio de contraseña, consultar el estado con el flujo legítimo, reautenticar y completar un cambio válido distinto si sigue pendiente. Mantener protegidos perfil, dispositivos y operaciones de personal. Conservar las cuentas existentes y usar el operador autorizado para recuperaciones explícitas.

**Integración aislada.** Con autorización, verificar el SHA remoto de `dev`, crear otra rama en un worktree separado a partir de ese SHA y traer únicamente `tooling/runtime-role-integrity/` desde el commit aprobado. Comparar todo el diff contra `dev`, cotejar la huella del SQL y repetir las suites. La activación de las rutas SQL y Edge se prepara en esa integración con autorización separada. Mantener esta rama de revisión y el PR #42 intactos.

**Decisión** · GO para revisión del candidato aislado. NO-GO para la intervención de DEV hasta acreditar los bloqueos de Auth, versiones activas y pruebas HTTP de integración. STAGING y PROD requieren autorizaciones independientes. La ventana del proxy de STAGING y las migraciones OPS `000044`–`000046` quedan fuera.
