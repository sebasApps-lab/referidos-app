# Integridad de roles de Referidos App

Parche local para el runtime de Referidos App, revisado desde `88b2ca7`. La base contiene las rutas de PWA y Android y las variantes de esquema identificadas en la línea base. Esta copia está preparada para revisión. El SQL está fuera del directorio activo de migraciones y el proxy de prueba carece de punto de entrada desplegable y configuración de Supabase.

## Contexto y alcance

OPS registra `0.2.2` como promovida hasta PROD. Los sitios Netlify de STAGING y PROD publican `0.1.7`. Promoción y publicación son pasos deliberadamente distintos del flujo. Ahorrar créditos de Netlify es una explicación plausible de la decisión histórica de dejar `0.2.2` sin publicar. La intención no está confirmada. El parche de autorización SQL puede validarse y aplicarse independientemente de la PWA y del versionado de OPS.

Las cuentas administradoras existentes se aprovisionaron según el procedimiento descrito por el operador. Primero se registró un cliente y luego un operador de confianza actualizó el rol en Supabase. El parche preserva esa operación con una identidad SQL autorizada. También conserva el aprovisionamiento de `soporte`, `dev` y `empleado` desde el backend existente.

## Parche

[`20261202000001_runtime_usuario_authority.sql`](migration/20261202000001_runtime_usuario_authority.sql)

- El trigger de Auth conserva la sincronización de email, teléfono y nombre. Retira la lectura de `raw_user_meta_data.role`. La confirmación de email existente conserva su sincronización separada.
- El cliente mantiene el INSERT con el rol público exacto `cliente` y estado `active`, o `negocio` y estado `pending`. El INSERT requiere el vínculo a Auth del solicitante y su email real. SQL deriva la marca de confirmación. Los identificadores y el tenant los generan el default y los triggers existentes.
- Una edición de perfil normal no cambia el rol, estado, email, marca de confirmación, identificadores ni tenant. Se preserva la transición inicial desde un perfil heredado sin rol y pendiente únicamente hacia un rol público con estado inicial válido. El esquema de los tres proyectos declara el rol obligatorio, aunque puede existir un perfil heredado con cadena vacía.
- El guard usa la identidad SQL efectiva y el rol de conexión. Cambiar claims o mencionar un rol en los metadatos no habilita el tratamiento de operador. El cliente no puede cambiar `account_status` después del alta. La activación existente desde el servidor conserva su contrato. Un operador SQL confiable conserva la capacidad de gestionar estados y roles.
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

**Resultado observado** · PostgreSQL 18.7 pasó en los tres fixtures, con dos aplicaciones de la migración en cada uno y preservación del perfil preexistente. OPS simulado pasó 19 de 19 pruebas. Huella SHA-256 del SQL probado `7b78caad7f7dfd74cdd321edf2adf9a69b153038c5df83001bab3e1e45877175`.

| Área | Cobertura |
| --- | --- |
| PWA y Android | INSERT histórico de cliente y negocio, perfil editable, identidad y email de Auth, tenant predeterminado, reanudación heredada. |
| Autoridad | Rechazo de roles no públicos en el alta, alteración de rol y estado tras el alta, edición de identidad o tenant, escritura de rol desde Auth, y bloqueo de un cambio de autoridad desde un definer llamado por el cliente. |
| Operador y servidor | Promoción manual y persistencia tras sincronizar Auth, alta de personal, alta autorizada de negocio y activación por el backend existente. |
| Sesiones | Sesión exacta activa, revocada, ausente o de otro usuario, bloqueo de DML de dispositivos desde cliente y retención servidor. |
| OPS | Suite de 19 pruebas, incluidas 3 nuevas sobre perfiles no admin o ambiguos, metadatos manipulables y pérdida del rol entre dos llamadas. Los rechazos e intentos de usar metadatos no llaman a OPS. |

## Riesgos residuales y dependencias

- El fixture prueba los contratos SQL y los payloads de las apps. Una prueba futura en DEV debe cubrir el recorrido de PWA y Android con Auth/PostgREST, además del contrato de Edge que ejecuta la activación.
- La activación en Edge usa credenciales servidor. El parche urgente conserva ese comportamiento, incluido el legado de Android. Exigir una invitación consumida en el INSERT o en la escritura final de estado rompería flujos heredados. También podría dejar sucursal y dirección activadas si el último paso falla. Como cambio posterior, mover la comprobación de la invitación y las transiciones de cuenta, sucursal y dirección a una operación servidor atómica, con compatibilidad explícita para perfiles anteriores. Revisar también la reactivación mediada por Edge de cuentas bloqueadas.
- La UI actual escribe indicadores de contraseña, MFA y verificación. Conviene contrastar esos indicadores con Auth y mover los que se usen para decisiones de seguridad al servidor en un cambio compatible. La protección de `role`, estado, identidad, email verificado y tenant no depende de esos indicadores.
- Las funciones administrativas activas pueden requerir el rol `admin` sin cotejar `account_status` en todas las rutas. Si se suspende una cuenta privilegiada, comprobar también el mecanismo autorizado de revocación de sesión o retirada de rol.
- El parche no corrige el arranque de los ZIP históricos ni el rechazo ES256 del gateway de STAGING. Tampoco integra las migraciones OPS `000044`, `000045` y `000046`.

## Aplicación futura y recuperación

1. **DEV.** Tras autorización, verificar sólo el destino explícito `btvrtxdizqsqrzdsgvsj`, el historial, los triggers y sus propietarios, la sesión y los escritores de perfiles. Conservar como evidencia las definiciones y ACL de cada objeto tocado. Comprobar qué clientes Android siguen en uso y cotejar sus payloads contra el contrato.
2. En DEV, aplicar únicamente la nueva migración runtime como operador de confianza. Confirmar triggers, permisos efectivos, misma cuenta admin y disponibilidad de la edición ordinaria. Probar con datos controlados el alta y el acceso de personal. Si la PWA alojada no arranca, usar el frontend local aprobado contra DEV. La validación del parche no requiere publicar en Netlify, registrar una release ni promoverla.
3. **STAGING.** Sólo con autorización independiente, repetir el preflight en `iegjfeaadayfvqockwov`. Verificar la misma corrección SQL conservando la protección de dispositivos ya existente. Mantener el candidato del proxy pendiente hasta confirmar la autorización de admin y no admin, la disponibilidad de las sesiones de prueba y la recuperación del proxy. El caso ES256 se sigue por separado.
4. **PROD.** Tras aprobación específica, aplicar el parche runtime a `ztcsrfwvjgqnmhnlpeye` con preflight y comprobaciones equivalentes. Revisar el riesgo de seguridad directo con prioridad propia. La corrección de una base puede avanzar con la PWA publicada sin cambiar, una vez acreditado su contrato.
5. **Fallo o respuesta perdida.** Consultar historial y catálogo del destino explícito antes de reintentar. Una excepción de la transacción deja los cambios sin confirmar. Si la migración ya está aplicada, conservar el bloqueo de rol y la sincronización segura. Si falla una escritura legítima, preparar una corrección acotada hacia adelante o usar la ruta de operador autorizada, según el caso. Evitar restaurar los grants amplios o el trigger anterior como recuperación rutinaria. Registrar los cambios de evidencia sin reescribir el historial.

**Decisión** · GO técnico para planificar una prueba controlada del parche SQL en DEV tras autorizar y superar su preflight. El funcionamiento completo con Auth, PostgREST y los clientes sigue pendiente de esa prueba. La ventana del proxy en STAGING y la migración OPS `000046` mantienen su NO-GO.

No hubo escrituras en servicios alojados, promociones, builds web, push ni PR. Las únicas consultas alojadas de esta fase devolvieron agregados de perfiles privilegiados.
