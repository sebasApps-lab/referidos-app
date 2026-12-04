# Respaldo de revisión de DEV

Este directorio conserva la evidencia del candidato `ec50613ef54c2845ad554cb63b9b50bd137e93fa`. Los archivos en `files/` tienen un sufijo adicional `.txt` para mantenerlos fuera de las rutas activas de Edge y migraciones. El sufijo es la única transformación aplicada a las copias de fuente y configuración. Git conserva sus bytes y saltos de línea. El verificador opera exclusivamente sobre archivos.

| Evidencia | Contenido |
| --- | --- |
| [`files/package/restore/`](files/package/restore/) | 44 copias completas, con 100 fuentes TypeScript y 44 TOML. |
| [`files/package/candidate/`](files/package/candidate/) | 44 candidatos completos, con 172 fuentes TypeScript y 44 TOML. |
| [`files/package/sql/`](files/package/sql/) | Migración coordinada, con los mismos bytes del paquete local. |
| [`files/capture/`](files/capture/) | 100 fuentes recuperadas de DEV y el inventario original `snapshot.json`. |
| [`files/review/`](files/review/) | Manifiesto, procedencia pública de las fuentes, lock de Deno y resultado de la comparación de tipos. |
| [`SHA256SUMS`](SHA256SUMS) | Huella de cada archivo en `files/`. |

La [procedencia pública](files/review/public-sources.json.txt) identifica por ruta y contenido las 55 variantes de fuente, verificadas mediante lectura anónima de GitHub. Se normalizaron los saltos de línea únicamente al comparar fuentes con el historial público. El inventario de los respaldos y de la captura usa SHA-256 de los bytes exactos. La huella del bundle alojado en el [manifiesto](files/review/manifest.json.txt) identifica la versión observada en Supabase. La huella de una fuente o configuración local identifica el archivo recuperado o reconstruido.

La revisión de publicación incluyó patrones de claves privadas, credenciales y tokens, además de valores literales y datos identificables. Se excluyeron los logs de consola con rutas locales. Las [pruebas del parche](../../../tests/) y la [validación documentada](../../README.md#validación-realizada) permanecen en el mismo commit, junto con el SQL candidato y el generador.

## Verificación independiente

Ejecutar desde la raíz de una copia de esta rama con Node 24 y las dependencias del repositorio instaladas. `<salida-nueva>` y `<regenerado-nuevo>` deben ser directorios inexistentes, por ejemplo dentro de `.android-local/`. Los comandos trabajan en local.

```powershell
node tooling/runtime-role-integrity/dev-edge/evidence/dev-ec50613/restore-evidence.mjs --verify
node tooling/runtime-role-integrity/dev-edge/evidence/dev-ec50613/restore-evidence.mjs <salida-nueva>
node tooling/runtime-role-integrity/dev-edge/prepare.mjs <salida-nueva>/capture <salida-nueva>/package --verify
node tooling/runtime-role-integrity/dev-edge/prepare.mjs <salida-nueva>/capture <regenerado-nuevo>
node tooling/runtime-role-integrity/dev-edge/prepare.mjs <salida-nueva>/capture <regenerado-nuevo> --verify
```

Para probar los handlers ya reconstruidos, fijar `RUNTIME_ROLE_EDGE_PACKAGE` al directorio `package/` extraído y usar las suites descritas en el procedimiento. La evidencia de integración usa PostgreSQL aislado y transportes sintéticos. El respaldo está destinado exclusivamente a revisión y restauración evaluada por separado.
