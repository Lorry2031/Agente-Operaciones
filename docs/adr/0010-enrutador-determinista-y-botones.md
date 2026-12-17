# ADR-0010: Enrutador determinista y payloads de botones

- Estado: aceptado
- Fecha: 2026-12-17

## Contexto

Por WhatsApp no solo escribe el conductor: también los conductores de carro taller, los aliados y los
coordinadores. Sus respuestas son decisiones de negocio (acepto, rechazo, apruebo, llegué) que no deben
depender de que el LLM interprete bien un texto. Pasar todo por Claude además cuesta tokens y latencia.

## Decisión

- Cada botón lleva un payload corto y validable: `WS:<orden>:Y|N`, `WSO:<orden>:GO|NO`,
  `ORD:<orden>:A|R`, `APR:<orden>:<opción>`, `ESC:<orden>:LIST`, `ARR:<orden>`, `OTW:<orden>`,
  `CNF:<orden>:Y|N`, `RAT:<orden>:1-5`, `VIEW:<orden>`, `ACK:<orden>`. Están en `packages/templates`
  (`payload`, `parseButtonReply`).
- `InboundRouter` (packages/engine) atiende primero cada mensaje:
  - Botones: se convierten en eventos del motor. Se verifica que quien responde sea el participante
    correcto (por ejemplo, solo el recurso asignado marca la llegada).
  - Mensajes libres de participantes activos (índice `PART#<teléfono>`): la ubicación de un carro
    taller calcula su ETA, la foto del recurso asignado cuenta como foto final, y "1"/"2" de un aliado
    acepta o rechaza. Cualquier otro texto recibe la indicación de usar los botones; a un coordinador
    con un escalamiento abierto se le reenvían las opciones.
  - Todo lo demás (la conversación con el conductor) va al agente con Claude.
- El número de orden en el payload, y no el teléfono, identifica el caso: una misma persona puede tener
  mensajes de varios casos.

## Alternativas descartadas

- **Que Claude interprete todas las respuestas**: flexible, pero un "sí" ambiguo podría asignar un
  servicio. Las decisiones de recursos y coordinadores deben ser exactas y auditables.
- **Payloads JSON**: más expresivos, pero WhatsApp limita el tamaño y no aportan nada sobre el formato corto.

## Consecuencias

- Los botones no gastan llamadas a Claude (el eval 1 lo verifica).
- Un carro taller que escribe texto libre no avanza el caso: se le pide usar los botones. Si en la
  operación real esto molesta, se puede pasar su texto a Claude con herramientas restringidas.
