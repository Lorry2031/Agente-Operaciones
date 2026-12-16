# ADR-0005: Modelo de datos en DynamoDB: pocas tablas por patrón de acceso

- Estado: aceptado
- Fecha: 2026-12-16

## Decisión

Tablas on-demand, con cifrado y PITR (salvo la de deduplicación):

| Tabla          | Claves                                                  | Índices                                                        | Uso                                                                  |
| -------------- | ------------------------------------------------------- | -------------------------------------------------------------- | -------------------------------------------------------------------- |
| Cases          | pk = caseId (y `COUNTER#order` para el número de orden) | byPhone (driverPhone, createdAt), byStatus (status, updatedAt) | Caso activo de un conductor; alarma de casos atascados               |
| Messages       | pk = `CONV#<tel>`, sk = `<ms>#<messageId>`              | byCase (caseId, sk)                                            | Conversación (existe antes que el caso); TTL de retención            |
| InboundDedup   | pk = `WA#<messageId>`                                   | —                                                              | Idempotencia del webhook; TTL 7 días                                 |
| Directory      | pk = `<TIPO>#<id>`, sk = META                           | byPhone (phone), byType (entityType, pk)                       | Clientes, vehículos, conductores, carros talleres, aliados, personal |
| ServiceCatalog | pk = `SERVICE#<código>`, sk = `<ALLY                    | WORKSHOP>#<id>`                                                | byType                                                               | Tarifa por servicio × recurso |
| Config         | pk = nombre de configuración                            | —                                                              | Tiempos, tope, modo copiloto (validados con zod)                     |

## Por qué no tabla única

Un diseño de tabla única optimiza costos a gran escala pero es más difícil de mantener y de explicar a un
equipo nuevo. Con el volumen de Lorry (decenas a cientos de casos al día) el costo de varias tablas es
irrelevante y la claridad gana.

## Alternativas descartadas

- **Aurora/RDS**: consultas más flexibles, pero servidor que administrar y costo fijo; los reportes van
  al data lake, no a la base operativa.
- **AWS AppConfig** para la configuración: buena validación y despliegue gradual, pero otra pieza; la
  tabla Config con validación zod basta por ahora.
