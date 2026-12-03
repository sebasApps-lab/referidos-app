# Control servidor para operaciones de personal

Este candidato queda fuera del árbol activo de funciones. El generador verifica la huella SHA-256 de cada entrada y prepara cambios sólo contra la fuente revisada. Verificarlo o generar el overlay no registra una función ni aplica una migración.

## Contrato de autorización

El handler verifica el Bearer en Auth del runtime configurado. Usa únicamente su clave publicable o la clave anon histórica del mismo proyecto. Comprueba el sujeto y el identificador de sesión del JWT. Luego usa el mismo Bearer en la RPC existente is_current_session_valid y lee el perfil propio bajo RLS. La RPC comprueba el par exacto de usuario y sesión y el estado de revocación. La consulta de perfil exige una fila única, el rol permitido por la operación, estado activo y must_change_password falso. Si falta evidencia, termina antes de que el handler haga trabajo privilegiado. Las respuestas de error se limitan a estados y códigos. [Control compartido](staff-gate.ts)

Los orígenes DEV, STAGING y PROD quedan limitados a los tres proyectos conocidos. El transporte usa HTTPS, métodos GET, cinco segundos por lectura, sin caché ni redirecciones. La URL, la clave y el rol requerido llegan de configuración y código del servidor. Los headers alternos del cliente no se usan como credenciales de esa conexión.

## Alcance del overlay

- **Soporte y administración.** Controles sobre gestión de tickets, notas, sesiones de agentes, alta administrativa y operaciones administrativas de promociones, negocios, QR y reportes. En la apertura de tickets, el control se aplica cuando el personal usa el origen administrativo. El camino normal del titular conserva su autorización existente.
- **Dev y empleado.** El rol dev mantiene las operaciones existentes de creación, listado y revocación de invitaciones junto a admin y soporte. El overlay no concede operaciones nuevas a empleado.
- **OPS y observabilidad.** Protege las ramas humanas de los proxies de DLQ, soporte y versionado, el despacho de apps, macros y telemetría y la simbolicación. Una denegación ocurre antes de las llamadas privilegiadas. Las ramas que ya verifican credenciales de máquina o cron conservan su propio contrato.
- **Recuperación y público.** Quedan disponibles onboarding, set-password, registro y revocación de sesiones, validación de alta y las rutas anónimas o de titular. Los callbacks, webhooks y workers conservan sus mecanismos existentes.

El [plan de cambios](overlay-plan.json) identifica los 36 handlers y las huellas de sus entradas. El generador se detiene si cambia alguno. El selector de roles de cada entrada reemplaza el guard humano original. Las comprobaciones de pertenencia y permisos de cada recurso siguen dentro de los handlers.

## Verificación y límites

Desde esta carpeta se comprueba el overlay y sus entradas.

    node render-overlay.mjs --check
    node --test overlay.test.mjs

La suite staff-gate_test.ts se ejecuta con Deno, resolución remota desactivada y red denegada. La suite Node comprueba que las 36 entradas generadas tienen sintaxis TypeScript válida y ejecuta los tres proxies centrales con módulos simulados. La prueba de Deno se ejecuta así desde la raíz de un checkout con dependencias locales.

    node node_modules/deno/bin.cjs test --no-config --no-lock --no-remote --no-npm --no-prompt --deny-net --deny-env --deny-read --deny-write --deny-run --deny-ffi tooling/runtime-role-integrity/staff-gate/staff-gate_test.ts

La opción --emit genera una carpeta nueva dentro de este directorio con el árbol de aplicación propuesto. Las fuentes activas quedan fuera de su destino de escritura. Este candidato depende de usuarios y user_session_devices protegidos en el runtime, la RPC de sesión existente y una ruta de cambio de contraseña que pueda terminar la rotación. Las sesiones de personal y la compatibilidad con clientes publicados requieren verificación en cada entorno antes de una activación.

Las rutas humanas directas de Referidos OPS conservan su autorización actual, porque OPS usa perfiles y Auth propios y este guard se basa en sesiones del runtime. Antes de exigir la misma política allí, hace falta comprobar los consumidores directos y definir autoridad de sesión y de contraseña en OPS. Las RPC y tablas accesibles directamente mediante PostgREST requieren sus propios controles SQL. La comprobación de autorización de Edge ocurre antes de la operación privilegiada y sus lecturas no forman una transacción con la escritura posterior.
