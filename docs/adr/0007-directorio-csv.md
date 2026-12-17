# ADR-0007: Directorio desde CSV detrás de DirectoryProvider

- Estado: aceptado (formato de columnas pendiente de validar con exportaciones reales)
- Fecha: 2026-12-16

## Decisión

- El agente consulta el directorio y el catálogo solo a través de `DirectoryProvider`.
- Fase 0–3: CSV exportados de Control Center y del módulo de aliados, subidos a
  `s3://<imports>/imports/<entidad>/*.csv`; una Lambda valida fila por fila y escribe en DynamoDB.
- Cada importación es completa por entidad: se poda lo que ya no viene, **solo** si no hubo errores y el
  archivo no estaba vacío (evita vaciar el directorio por un archivo mal exportado).
- Reporte por importación en `reports/<entidad>/<batch>.json`.
- Fase 4: implementación con el MCP de Control Center, sin tocar el agente.

## Alternativas descartadas

- **Leer directamente de Control Center hoy**: no hay API/MCP disponible antes de enero de 2027.
- **Hoja de cálculo compartida como fuente en línea**: sin validación ni control de cambios.
