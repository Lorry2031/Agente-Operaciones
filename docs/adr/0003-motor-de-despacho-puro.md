# ADR-0003: Lógica de despacho en TypeScript puro; Step Functions como ejecutor durable

- Estado: aceptado
- Fecha: 2026-12-16

## Contexto

La secuencia de asignación (3.5) y el escalamiento (3.7) tienen tiempos exactos (minuto 5, minuto 10,
5 minutos por coordinador) que deben ser configurables y estar cubiertos por pruebas en sus límites. Las
esperas no pueden vivir en una Lambda ni en la memoria del LLM.

## Decisión

- Las decisiones se implementan como funciones puras en `packages/rules`, por ejemplo
  `decideDispatch(estado, evento, config, ahora) → { acciones, esperarHasta | esperarRespuesta }`.
- Step Functions (Standard) ejecuta un ciclo durable por caso: invocar la Lambda de decisión → ejecutar
  acciones → esperar (Wait hasta una marca de tiempo, o task token con timeout) → volver a decidir.
- Los estados de alto nivel del ciclo tienen nombre (BuscandoCarroTaller, BuscandoAliado, Escalando) para
  conservar la trazabilidad visual en la consola.
- El simulador ejecuta las mismas funciones con un reloj virtual: "aliado al minuto 10" se prueba en ms.

## Alternativas descartadas

- **Toda la lógica en ASL (JSON)**: diagrama más descriptivo, pero reglas de negocio en JSON, difíciles
  de probar con reloj simulado y de revisar en code review.
- **EventBridge Scheduler + temporizadores en DynamoDB**: más código propio para reintentos y menor
  visibilidad por caso.

## Consecuencias

- El diagrama de Step Functions es más genérico; la bitácora de eventos del caso complementa la traza.
- 100% de cobertura exigida en `packages/rules`.
