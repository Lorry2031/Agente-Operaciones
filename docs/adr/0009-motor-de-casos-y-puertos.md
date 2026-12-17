# ADR-0009: Motor de casos con puertos; guardar primero, enviar después

- Estado: aceptado
- Fecha: 2026-12-17

## Contexto

El reductor puro de `packages/rules` (`decide(estado, evento) → {estado, acciones, wakeAt}`) decide qué
hacer, pero alguien tiene que leer el caso, guardar el estado nuevo, enviar los WhatsApp y programar el
siguiente despertar. Lo mismo tiene que funcionar en Lambda, en las pruebas, en los evals y en el
simulador. Además, dos mensajes del mismo caso pueden procesarse a la vez (un carro taller responde
mientras el conductor escribe).

## Decisión

- `packages/engine` (`CaseEngine`) orquesta: leer → `decide` → **guardar con bloqueo optimista** →
  ejecutar acciones → programar el despertar. Si al guardar la versión cambió, reintenta desde la lectura
  (hasta 3 veces).
- Todo lo externo es un puerto: `CaseRepository`, `MessagingChannel`, `ContactActivity` (ventana de 24 h),
  `ParticipantIndex`, `WakeScheduler`, `MetricsPublisher`, `ConfigSource`, `DirectoryProvider`,
  `EtaProvider`. Hay adaptadores en memoria (`memory.ts`, `createLocalSystem`) y en AWS (`packages/aws`).
- Orden **guardar → enviar**: un envío fallido no deshace la decisión. Se registra (`SEND_FAILED`) y el
  caso sigue; el seguimiento (recordatorios, escalamiento) lo cubre.
- La ventana de 24 h se calcula con la última entrada de cada número; fuera de ella se usa la plantilla
  aprobada (packages/templates).

## Alternativas descartadas

- **Enviar y luego guardar**: si el guardado falla, el taller recibe una orden que el sistema no recuerda
  y se repite en el reintento. Es peor que un mensaje no entregado.
- **Outbox transaccional** (guardar los envíos pendientes con el caso y despacharlos desde un stream): más
  robusto ante caídas a mitad de envío, pero más piezas para la fase 1. Se puede agregar sin cambiar los
  puertos si los envíos perdidos aparecen en las métricas.
- **Bloqueo pesimista por caso**: más simple de razonar, pero exige un lock con expiración en DynamoDB;
  los conflictos reales son raros y el reintento es barato.

## Consecuencias

- Las pruebas del motor corren sin AWS en milisegundos y con reloj virtual.
- Una caída entre guardar y enviar puede dejar un mensaje sin salir. Queda visible en logs y métricas, y
  los tiempos de seguimiento lo recuperan.
