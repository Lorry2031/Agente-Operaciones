# ADR-0011: Ciclo por caso con Step Functions y task token; claves de datos

- Estado: aceptado (amplía ADR-0003 y ADR-0005)
- Fecha: 2026-12-17

## Contexto

El reductor siempre devuelve `wakeAt`: cuándo hay que volver a mirar el caso (minuto 5, minuto 10,
ventana de 90 s, espera del aliado, recordatorios de cierre). Un mensaje puede adelantar ese momento
(todos los talleres respondieron) o eliminarlo (el caso se cerró). Un estado Wait de Step Functions no
se puede interrumpir.

## Decisión

- Una ejecución Standard por caso, con nombre igual al `caseId` (idempotente). La arranca el
  despertador cuando se crea el caso.
- El ciclo tiene dos pasos:
  - **Decidir** (Lambda `decide`): entrega un evento TIMER al motor y devuelve `{done, waitSeconds}`.
  - **Esperar** (Lambda `registerWait` con `.waitForTaskToken` y `TimeoutSecondsPath = $.waitSeconds`):
    guarda el token y `waitUntil` en el caso, solo si la versión no cambió.
  - Al vencer el timeout (`States.Timeout`) se vuelve a Decidir. Ese vencimiento es el despertar normal.
- Despertar antes: cuando el motor guarda un caso cuyo nuevo `wakeAt` es anterior a `waitUntil`, o que
  terminó, envía `SendTaskSuccess` con el token, y el ciclo vuelve a Decidir de inmediato.
- Carrera cubierta: si mientras Decidir corría llegó un mensaje, `registerWait` lo detecta (versión
  distinta, o `wakeAt` anterior a lo esperado) y libera su propio token en el acto.
- Tope de espera de 24 h y de ejecución de 14 días. El monitor (cada 5 min) publica `OverdueTimers`.
  Su alarma es el criterio 9 de casos atascados.
- Claves en DynamoDB:
  - Tabla Cases: `CASE#<id>` (con `version`), `COUNTER#order`, `PART#<teléfono>`.
  - Tabla Messages: `TURN#<caseId>` (historial de conversación por caso, con TTL).
  - Tabla Dedup: `ACT#<teléfono>` (última entrada, TTL 2 días).

## Alternativas descartadas

- **Wait hasta timestamp + reinicio de la ejecución al cambiar**: requiere detener y crear ejecuciones
  con nombres nuevos, y pierde la traza única por caso.
- **EventBridge Scheduler por temporizador**: un schedule por tiempo y caso, con limpieza manual. Más
  piezas y peor visibilidad.
- **Sondeo periódico de todos los casos**: sencillo, pero impreciso (la granularidad del sondeo) y caro
  a medida que crecen los casos.

## Consecuencias

- La consola de Step Functions muestra la historia de cada caso como un ciclo Decidir/Esperar.
  El detalle de negocio está en `statusHistory` y en los eventos del data lake.
- Si el ciclo de un caso falla (Decidir agotó reintentos), la alarma `CaseCycleFailed` avisa. El caso
  se atiende a mano: el runbook explica cómo.
