# Verificación de la contención del outbox de DEV

La contención independiente del outbox se aplicó y se verificó en la ventana autorizada.

| Comprobación | Resultado |
| --- | --- |
| Integridad de la transacción aprobada | SHA-256 verificado antes y después de conservar la copia operativa. |
| Retención de eventos | Inventario conservado y cero eventos elegibles para despacho o poda. |
| Pausa del despachador | Código activo cotejado con la fuente aprobada. La sonda devolvió HTTP 503 `outbox_paused`. |
| Drenaje | Verificado con el registro de actividad, la ausencia de nuevos reclamos y el límite de ejecución del worker. |
| Encolado de servidor | Contrato comprobado mediante el catálogo y el ensayo local ya aprobado. |

SHA-256 del SQL ejecutado

`988bbbab00ec8a6ef7adec9e25dcea81f976464fc13d46e3eef59bb619924d23`

El SQL exacto, los detalles operativos y las observaciones originales se conservan en el expediente local. La contención requiere una revisión de capacidad antes de ampliarse y carece de reapertura automática. La intervención integral y la conciliación del histórico requieren sus propias autorizaciones.
