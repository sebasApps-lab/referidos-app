# Integridad de roles de Referidos App

Parche local para el runtime de Referidos App, revisado desde `88b2ca7` y corregido sobre `954c1045`. La base contiene las rutas de PWA y Android y las variantes de esquema identificadas en la línea base. Los candidatos SQL y Edge están bajo `tooling/`, fuera de las rutas activas.

## Contexto y alcance

OPS registra `0.2.2` como promovida hasta PROD. Los sitios Netlify de STAGING y PROD publican `0.1.7`. Promoción y publicación son pasos deliberadamente distintos del flujo. Ahorrar créditos de Netlify es una explicación plausible de la decisión histórica de dejar `0.2.2` sin publicar. La intención no está confirmada. El parche de autorización SQL puede validarse y aplicarse independientemente de la PWA y del versionado de OPS.

Las cuentas administradoras existentes se aprovisionaron según el procedimiento descrito por el operador. Primero se registró un cliente y luego un operador de confianza actualizó el rol en Supabase. El parche preserva esa operación con una identidad SQL autorizada. También conserva el aprovisionamiento de `soporte`, `dev` y `empleado` desde el backend existente.

## Parche

[`20261202000001_runtime_usuario_authority.sql`](migration/20261202000001_runtime_usuario_authority.sql)

- El trigger de Auth conserva la sincronización de email, teléfono y nombre. Retira la lectura de `raw_user_meta_data.role`. La confirmación de email existente conserva su sincronización separada.
- El cliente mantiene el INSERT con el rol público exacto `cliente` y estado `active`, o `negocio` y estado `pending`. El INSERT requiere el vínculo a Auth del solicitante y su email real. SQL deriva la marca de confirmación. Los identificadores y el tenant los generan el default y los triggers existentes.
- Una edición de perfil normal no cambia el rol, estado, email, marca de confirmación, identificadores ni tenant. Se preserva la transición inicial desde un perfil heredado sin rol y pendiente únicamente hacia un rol público con estado inicial válido. El esquema de los tres proyectos declara el rol obligatorio, aunque puede existir un perfil heredado con cadena vacía.
- El guard usa la identidad SQL efectiva y el rol de conexión. Cambiar claims o mencionar un rol en los metadatos no habilita el tratamiento de operador. El cliente no puede cambiar `account_status` después del alta. La activación existente desde el servidor conserva su contrato. Un operador SQL confiable conserva la capacidad de gestionar estados y roles.
- `must_change_password` queda protegido contra escrituras del cliente que cambien el valor. El personal sigue pudiendo usar el contrato `POST set-password` de la PWA. El [candidato Edge](server/set-password/index.ts) envía el cambio a Auth con el JWT del propio usuario, de modo que Auth aplica su política y puede rechazar repetir la contraseña. El trigger confirma la marca en la misma transacción al observar la forma de escritura de `UpdatePassword` de GoTrue. Un login que sólo recalcula el hash, un token de recuperación que cambia por separado y una escritura sin cambio de hash conservan la exigencia de rotación. Después de Auth, Edge lee ambas marcas y falla si un perfil existente sigue sin sincronizarse. El cliente histórico puede reenviar los mismos valores.
- DEV conserva permisos de escritura directa sobre `user_session_devices` por la discrepancia histórica de `20260208`. El parche corrige el acceso directo en los tres runtimes, deja la lectura de sesiones bajo RLS y reserva la RPC de retención a `service_role`, que usa el backend. El SQL verifica los permisos efectivos antes de confirmar la transacción.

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

**Resultado observado** · PostgreSQL 18.7 pasó en las tres variantes, con dos aplicaciones de la migración en cada una y preservación del perfil preexistente. Pasaron 22 pruebas Deno con transporte simulado, 19 del proxy OPS y 3 de `set-password`. Huella SHA-256 del SQL probado `cd5247aeb2da4ab15902d9ee1309a6ae9e91bdcaaffb119e9ab8854250755b1d`.

| Área | Cobertura |
| --- | --- |
| PWA y Android | INSERT histórico de cliente y negocio, perfil editable, identidad y email de Auth, tenant predeterminado, reanudación heredada. |
| Autoridad | Rechazo de roles no públicos en el alta, alteración de rol y estado tras el alta, edición de identidad o tenant, escritura de rol desde Auth, y bloqueo de un cambio de autoridad desde un definer llamado por el cliente. |
| Operador y servidor | Promoción manual y persistencia tras sincronizar Auth, alta de personal, alta autorizada de negocio y activación por el backend existente. |
| Sesiones | Sesión exacta activa, revocada, ausente o de otro usuario, bloqueo de DML de dispositivos desde cliente y retención servidor. |
| Rotación | Rechazo de false o NULL desde perfil propio. Rehash, recuperación por separado y eliminación de contraseña conservan la obligación. Cambio válido de Auth, rollback, sincronización y escritura histórica idempotente. El handler simulado confirma el destino, el usuario devuelto por Auth, el rechazo de reutilización y el fallo seguro si falta sincronización. |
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
- **Alto antes de aplicar.** Verificar la versión y configuración de Auth que usa DEV y reproducir el cambio válido, la repetición, la reautenticación y el control de sesiones. La distinción entre rotación y rehash depende del contrato SQL de GoTrue. El Edge actual usa Auth Admin y debe reemplazarse coordinadamente. Si DEV exige contraseña actual o nonce y la PWA instalada sólo envía `password`, preparar y probar la adaptación del cliente antes de aplicar. Reemitir una contraseña temporal mediante un operador requiere volver a marcar la obligación. [Escritura de rotación en GoTrue](https://github.com/supabase/auth/blob/master/internal/models/user.go) · [Mantenimiento de hash en login](https://github.com/supabase/auth/blob/master/internal/api/token.go)
- **Alto para considerar obligatoria la política de personal.** AppGate abre el modal. Las operaciones sensibles de personal requieren su propio control servidor de la marca y una excepción explícita para poder cambiar la contraseña. El candidato protege la marca en SQL. La revisión de ese perímetro y la compatibilidad con Android son una tarea separada.
- **Medio, separado del despliegue de roles.** `has_password` sigue siendo un espejo de interfaz. PWA y Android lo escriben después de Auth y onboarding también lo puede inferir de la identidad de correo. Antes de cerrarlo, reemplazar ese escritor y derivar el estado real de Auth con un booleano, sin devolver hashes. La rotación corregida sí lo actualiza con evidencia de Auth.
- **Medio, separado del despliegue de roles.** `verification_status`, los datos reflejados de MFA y los indicadores de PIN o biometría participan en interfaz y navegación. Los clientes los escriben directamente. La verificación de seguridad debe consultar confirmación de Auth, factores verificados y AAL del JWT validado. Los estados de avance y las preferencias locales preservan su contrato actual.
- Las funciones administrativas activas pueden requerir el rol `admin` sin cotejar `account_status` en todas las rutas. Si se suspende una cuenta privilegiada, comprobar también el mecanismo autorizado de revocación de sesión o retirada de rol.
- El parche no corrige el arranque de los ZIP históricos ni el rechazo ES256 del gateway de STAGING. Tampoco integra las migraciones OPS `000044`, `000045` y `000046`.

## Aplicación futura y recuperación

1. **Preflight DEV de solo lectura.** Confirmar la referencia del destino `btvrtxdizqsqrzdsgvsj` fuera del propio SQL. Ejecutar [la consulta de catálogo, agregados e historial](preflight-dev.read-only.sql) con una identidad autorizada para lecturas. Revisar `transaction_read_only = on`, propietarios, permisos para crear el trigger en Auth, políticas RLS, ACL de sesiones, y ausencia de un trigger de alta que copie rol desde metadatos. Verificar que el ID de migración esté libre. Guardar huellas y recuentos sin extraer perfiles. Leer por separado los metadatos del Edge `set-password` y la configuración de reautenticación y contraseña actual, registrando sólo ajustes no secretos. Contrastar el APK y la PWA en uso con el contrato.
2. **Ventana DEV posterior, con autorización.** Preparar reversión de Edge y una ventana coordinada para SQL y `set-password`. Confirmar que el Edge antiguo deje de atender el flujo de personal al aplicar la protección. Probar con una cuenta de ensayo la contraseña anterior y la nueva, marca antes y después, inicio de sesión posterior, alta de personal, y registro y edición ordinarios. Si la PWA alojada no arranca, usar el frontend local aprobado contra DEV. Verificar los usuarios y el catálogo después. Esta prueba no requiere publicar en Netlify, crear una release ni promoverla.
3. **STAGING.** Sólo con autorización independiente, repetir el preflight en `iegjfeaadayfvqockwov`. Verificar la misma corrección SQL conservando la protección de dispositivos ya existente. Mantener el candidato del proxy pendiente hasta confirmar la autorización de admin y no admin, la disponibilidad de las sesiones de prueba y la recuperación del proxy. El caso ES256 se sigue por separado.
4. **PROD.** Tras aprobación específica, aplicar el parche runtime a `ztcsrfwvjgqnmhnlpeye` con preflight y comprobaciones equivalentes. Revisar el riesgo de seguridad directo con prioridad propia. La corrección de una base puede avanzar con la PWA publicada sin cambiar, una vez acreditado su contrato.
5. **Fallo o respuesta perdida.** Consultar historial y catálogo del destino explícito antes de reintentar. Una excepción de la transacción deja los cambios sin confirmar. Si la migración ya está aplicada, conservar el bloqueo de rol y la sincronización segura. Si falla una escritura legítima, preparar una corrección acotada hacia adelante o usar la ruta de operador autorizada, según el caso. Evitar restaurar los grants amplios o el trigger anterior como recuperación rutinaria. Registrar los cambios de evidencia sin reescribir el historial.

**Integración aislada.** Con autorización, verificar el SHA remoto de `dev`, crear otra rama en un worktree separado a partir de ese SHA y traer únicamente `tooling/runtime-role-integrity/` desde el commit aprobado. Comparar todo el diff contra `dev`, cotejar la huella del SQL y repetir las suites. La activación de las rutas SQL y Edge se prepara en esa integración con autorización separada. Mantener esta rama de revisión y el PR #42 intactos.

**Decisión** · GO para revisar el candidato y preparar una validación coordinada. NO-GO para aplicar sólo SQL o ejecutar la ventana de DEV antes de superar el preflight. La ventana del proxy de STAGING y la migración OPS `000046` siguen fuera de esta intervención.
