# Escritores de perfiles y dispositivos

El overlay produce una copia revisable de `validate-registration` y `delete-account` a partir del código fuente actual. Lee el archivo de entrada por stdin, escribe el resultado por stdout y devuelve un error si el código que debe sustituir cambió. Las Edge activas se conservan en `apps/referidos-app/supabase/functions`.

```sh
node tooling/runtime-role-integrity/runtime-writers/overlay.mjs validate-registration < copia-original/validate-registration/index.ts > copia-candidata/validate-registration/index.ts
node tooling/runtime-role-integrity/runtime-writers/overlay.mjs delete-account < copia-original/delete-account/index.ts > copia-candidata/delete-account/index.ts
node --test tooling/runtime-role-integrity/runtime-writers/overlay.test.mjs
```

Mantén separadas las rutas de entrada y salida. Las pruebas cargan los handlers candidatos con Auth y PostgREST sintéticos y se ejecutan con Node 24 sin red.

| Ruta | Identidad y alcance |
| --- | --- |
| `validate-registration` | Auth verifica el JWT y el perfil se lee por `id_auth`. El candidato admite sólo `pending` y `active` antes de tocar datos relacionados. Una activación escribe sólo el perfil, el actor, el rol y el estado `pending` coincidentes. Si otra solicitud lo dejó activo, devuelve éxito. Si cambió a un estado no elegible, conserva el estado y devuelve `valid:false`. El negocio activo sigue pasando por la validación y sincronización existente de sucursal y dirección. [Código base](../../../apps/referidos-app/supabase/functions/validate-registration/index.ts#L65) |
| `delete-account` | Auth verifica el JWT y su ID debe ser el `userId` de la solicitud. El candidato usa únicamente `id_auth = user.id` para leer y borrar el perfil, y restringe el borrado de negocios a los IDs de perfil así obtenidos. Los perfiles huérfanos que no estén asociados a ese ID requieren saneamiento por separado. [Código base](../../../apps/referidos-app/supabase/functions/delete-account/index.ts#L33) |
| `support-admin-create-user` | El solicitante valida Auth y su perfil debe tener rol `admin`. El rol de destino está acotado a personal. La versión revisada comprueba el rol del actor, con controles de estado, sesión y rotación tratados en el perímetro de personal. [Código base](../../../apps/referidos-app/supabase/functions/support-admin-create-user/index.ts#L39) |
| `session-register` y `prune_user_session_devices` | El registro usa el usuario autenticado y el `session_id` del JWT. El identificador de dispositivo es aportado por el cliente y la deduplicación se limita al mismo usuario. La poda se invoca con credencial servidor y elimina entradas según la última actividad, incluidas entradas revocadas. El endurecimiento SQL limita la ejecución directa de la poda a `service_role`. [Registro](../../../apps/referidos-app/supabase/functions/session-register/index.ts#L29) · [Poda](../../../apps/referidos-app/supabase/migrations/20260206_000001_user_session_devices.sql#L82) |
| `session-list`, `session-revoke` y `session-revoke-all` | Verifican el registro activo de la sesión solicitante y acotan sus escrituras al usuario autenticado. [Revocación](../../../apps/referidos-app/supabase/functions/session-revoke/index.ts#L25) |

El flujo existente permite crear el perfil de negocio pendiente antes de consumir la invitación. La activación todavía verifica los datos del negocio sin requerir el registro de consumo en la misma operación. Mantener separados esos pasos preserva el contrato de alta de PWA y Android. Un cambio posterior puede ligar consumo y activación en el servidor tras identificar los perfiles pendientes históricos.

Las operaciones comerciales de limpieza y promoción siguen siendo peticiones separadas. El filtro de escritura impide revertir un cambio concurrente de estado sobre el perfil, aunque algunos cambios relacionados pueden haber ocurrido antes. El borrado de cuenta conserva sus pasos separados en PostgREST y Auth. Las pruebas no verifican la configuración de un entorno Supabase desplegado.
