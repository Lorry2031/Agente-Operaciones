# Decisiones y pendientes

## Decididos

| Tema                                   | Decisión                                                                                                                                         | Fecha      |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ---------- |
| Región AWS                             | us-east-1                                                                                                                                        | 2026-12-16 |
| Proveedor de Claude                    | Amazon Bedrock (ADR-0002)                                                                                                                        | 2026-12-16 |
| Arquitectura del despacho              | Lógica pura en TS + Step Functions como ejecutor (ADR-0003)                                                                                      | 2026-12-16 |
| Motor y envíos                         | Guardar primero, enviar después (ADR-0009)                                                                                                       | 2026-12-17 |
| Respuestas de recursos                 | Botones con enrutador determinista (ADR-0010)                                                                                                    | 2026-12-17 |
| Tiempos por caso                       | Ciclo con task token (ADR-0011)                                                                                                                  | 2026-12-17 |
| Agente                                 | Herramientas estrictas y prompt versionado (ADR-0012)                                                                                            | 2026-12-17 |
| Varias confirmaciones de carros taller | Ventana de 90 s y se elige el de menor tiempo de llegada                                                                                         | 2026-12-17 |
| Aliados                                | Uno a la vez por cercanía, 10 min cada uno; 2 sin respuesta → coordinador                                                                        | 2026-12-17 |
| Fotos antes del despacho               | Sin fotos de llanta y placa no hay servicio: recordatorio al min 5, cierre y reporte al 10; el coordinador puede «Despachar igual» (orden nueva) | 2026-12-17 |
| Tope de aprobación                     | $200.000 comparados con IVA y desplazamiento incluidos                                                                                           | 2026-12-17 |

## Abiertos: la fase 1 usa un valor por defecto configurable

Ninguno bloquea staging. Cada uno tiene un valor por defecto en la tabla Config o en el código, y se
cambia cuando Lorry decida.

| #   | Tema                                                                                   | Valor por defecto en la fase 1                                                                            |
| --- | -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| 1   | Estándares de Infinity Tech (lenguaje, CI/CD, cuentas AWS)                             | TypeScript, pnpm, GitHub Actions                                                                          |
| 2   | Formato real de las exportaciones de Control Center y aliados                          | Formato de `docs/data/csv-format.md`; se ajusta el importador con un archivo anonimizado                  |
| 3   | Tarifa interna de los carros talleres                                                  | $0 en el catálogo (nunca supera el tope)                                                                  |
| 5   | Minutos 5-10 sin voz; carro taller que confirma tarde                                  | Minuto 5: recordatorio + aviso al director; minuto 10 fijo; al que confirma tarde se le agradece y libera |
| 7   | Momento de la aprobación                                                               | Con candidato concreto, antes de la orden formal; el coordinador puede elegir otra opción                 |
| 9   | Conductor que nunca confirma                                                           | 2 recordatorios cada 30 min y luego escala para cierre manual                                             |
| 10  | Llantería de inventario, turnos de coordinadores, grupos actuales, horarios de aliados | Sin implementar en la fase 1 (se definen con operaciones)                                                 |
| 11  | Retención de fotos y conversaciones                                                    | Ver runbook, sección Ley 1581; pendiente de validación legal                                              |
| 12  | ETA real por carretera                                                                 | Línea recta × factor (ADR-0008) hasta aprobar la API de rutas                                             |
| 13  | Acciones IAM de Bedrock Mantle e ids de modelo                                         | Verificar en la cuenta tras el primer despliegue (runbook)                                                |
