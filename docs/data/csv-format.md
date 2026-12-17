# Formato de los CSV del directorio

Se suben a `s3://<bucket-imports>/imports/<entidad>/<nombre>.csv`. Cada archivo es una **foto completa**
de la entidad. Ejemplos con datos ficticios en `tools/simulator/fixtures/directorio/`.

Tolerancias: separador `;` o `,` (se detecta), BOM de Excel, cabeceras con tildes o mayúsculas
("Teléfono" = `telefono`), miles con punto (`$ 80.000`), decimales con coma (`10,9639`), booleanos
`si/sí/no/1/0/true/false/x`. Teléfonos colombianos de 10 dígitos se completan con +57.

Si las exportaciones reales usan otros nombres de columna, se configuran alias sin tocar el código.

| Entidad (carpeta) | Columnas obligatorias                                                                                                                                   | Opcionales                           |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| `clientes`        | cliente_id, nombre, contrato_vigente                                                                                                                    | fin_contrato (AAAA-MM-DD)            |
| `vehiculos`       | placa, cliente_id                                                                                                                                       | tipo_vehiculo, conductor_id, llantas |
| `conductores`     | conductor_id, nombre, telefono, cliente_id                                                                                                              | —                                    |
| `carros_taller`   | carro_taller_id, nombre, conductor_nombre, conductor_telefono, activo                                                                                   | base_lat, base_lng                   |
| `aliados`         | aliado_id, nombre, telefono, lat, lng, activo                                                                                                           | ciudad, horario                      |
| `personal`        | persona_id, nombre, telefono, rol (`coordinador`/`director`), prioridad, activo                                                                         | —                                    |
| `catalogo`        | servicio_codigo, servicio_nombre, tipo_recurso (`aliado`/`carro_taller`), recurso_id, tarifa_cop, incluye_iva, incluye_desplazamiento, es_cambio_llanta | —                                    |

Notas:

- `llantas`: pares `POSICION:MEDIDA` separados por `|`, ej. `E1-IZQ:295/80R22.5|E2-DER-EXT:295/80R22.5`.
  La convención de posiciones (eje, lado, interna/externa) está **pendiente de validar** con operaciones.
- `catalogo` con `recurso_id = *` y `tipo_recurso = carro_taller` aplica a todos los carros talleres.
  Los servicios con carros talleres propios no llevan costo para el caso: se cargan con `$ 0` (decisión de
  Lorry, 2026-12-17; el costo se estipula internamente). Por eso nunca requieren aprobación por tope, pero
  sí por cambio de llanta o en modo copiloto.
- `prioridad` define el orden de cobertura de coordinadores (1 = primero).

## Reporte de importación

`reports/<entidad>/<batch>.json` con filas totales, válidas, errores (`{ row, message }`), escritas y podadas.
Si hay errores, las filas válidas se escriben pero **no se borra nada** del directorio.
