# Complemento de lectura del registro de aplicaciones

El [respaldo histórico de 44 funciones](../dev-ec50613/) sigue anclado a `b04d820085ecc6d8dce3e68d4cd1446381fc079f`. Este complemento contiene las tres entradas actualizadas, su único módulo compartido modificado y la configuración del paquete anónimo. El [manifiesto actual](../../manifest.json) fija las huellas de los 45 paquetes completos y de la migración.

El paquete adicional `support-create-anon-thread` parte de la versión 67 de DEV con JWT habilitado. La [captura complementaria](capture/snapshot.json.txt) fija todos sus archivos, incluida la huella del bundle alojado. Se guardan dos fuentes cuyos bytes faltaban en la captura anterior. Las otras tres se reutilizan por ruta y SHA-256 exactos. La [procedencia pública](public-sources.json) se comprobó con lectura anónima de GitHub. Sólo para esa comparación se normalizaron los saltos de línea y el BOM. La captura y las copias conservan sus bytes exactos.

Las entradas y el módulo compartido se pueden revisar directamente en [candidates](candidates/). Los archivos tienen un sufijo inerte `.txt` y su contenido se fija en [SHA256SUMS](SHA256SUMS). Las demás dependencias y los dos TOML previos se reconstruyen desde la captura histórica. El SQL y el generador están en el árbol de herramientas.

## Reconstrucción local

Extraer primero la captura histórica con `restore-evidence.mjs` del respaldo anterior. Desde esta revisión, pasar su directorio `capture/` a `prepare.mjs <captura> <paquete-nuevo>`. El generador incorpora la captura complementaria y verifica las huellas de los 45 paquetes. Repetir con `--verify` coteja el paquete generado en disco. Para reconstruir la revisión histórica de 44 funciones, usar su generador en el commit `b04d8200`.

## Contrato y pruebas

- Los tres handlers consultan `support_resolve_cached_app_channel(text,text)` mediante GET. La consulta devuelve el alias disponible o el fallback correspondiente. Un error, respuesta vacía o RPC aún ausente usa el alias local. El cliente jamás reintenta con el resolutor antiguo ni solicita una sincronización.
- El SQL candidato mantiene el contrato de la RPC antigua y excluye los registros caducados mediante un filtro de lectura. La sincronización autorizada continúa actualizando la caché y retirando registros obsoletos. La RPC explícita de poda conserva el acceso de servicio.
- La autorización de personal precede a la resolución en las rutas que la requieren. Una solicitud ordinaria conserva la titularidad y la reutilización de su ticket. La ruta anónima conserva su canal por defecto y el token de seguimiento.
- Pasaron los tres catálogos de PostgreSQL aislado con doble aplicación, las 35 pruebas Deno y las 19 Node. Deno empaquetó 45 candidatos y 45 originales. El análisis de tipos reportó 192 diagnósticos heredados en ambos conjuntos y cero nuevos. Supabase CLI validó el TOML adicional.

La comprobación real de autorización, resolución y sincronización queda para la ventana DEV autorizada.
