# ADR-0012: Agente con herramientas estrictas, prompt versionado y transcripción por lotes

- Estado: aceptado
- Fecha: 2026-12-17

## Contexto

El conductor escribe como habla: audios, fotos, ubicación, varias cosas en un mensaje. Claude tiene
que entender, extraer datos y conversar, pero no decidir tarifas, tiempos ni aprobaciones.

## Decisión

- Ciclo manual de herramientas con `@anthropic-ai/bedrock-sdk`:
  - Cliente Mantle con el rol IAM de la Lambda, sin llaves.
  - Máximo 8 iteraciones por turno; maneja `pause_turn`.
  - Ante una negativa del modelo, reintenta una vez con el modelo de respaldo.
  - Si todo falla, responde con un mensaje fijo y escala a un coordinador.
- 12 herramientas con `strict: true` y `additionalProperties: false`: identify_vehicle,
  record_incident, classify_service, request_location, request_photos, assess_photo, start_dispatch,
  get_case_status, escalate, add_observation, confirm_resolution, cancel_case.
  - Cada una escribe hechos (`facts`) o eventos en el motor; ninguna asigna recursos directamente.
  - `start_dispatch` devuelve DISPATCHED, MISSING (lo que falta) o ESCALATED según las reglas.
  - Los datos de seguridad (accidente, riesgo, sitio peligroso) solo se pueden activar, nunca desactivar.
- Prompt de sistema versionado en `services/agent-worker/prompts/system.v1.ts`:
  - `SYSTEM_PROMPT_VERSION` se registra en cada turno.
  - Cambiar el prompt significa crear `system.v2.ts` y correr los evals.
  - El estado del caso se inyecta como bloque `<estado_caso>` y el prompt de sistema va con caché.
- Historial por caso (`TURN#<caseId>`), últimos 20 turnos. Un caso nuevo no hereda la conversación
  anterior del mismo conductor.
- Notas de voz: Amazon Transcribe por lotes (es-US), con espera de hasta 45 s. Si no termina o no se
  entiende, Claude recibe "[audio que no se pudo transcribir]" y pide que lo escriba.
- Fotos: se guardan en S3 (`media/<caseId>/`) y Claude las ve como imagen con su `key`, para
  clasificarlas con `assess_photo`.

## Alternativas descartadas

- **Tool runner del SDK**: menos código, pero el ciclo manual permite cortar a las 8 iteraciones,
  registrar cada herramienta y escalar con control fino.
- **Transcribe streaming**: menor latencia, pero más complejo en Lambda (HTTP/2, manejo del flujo). Una
  nota de voz de 10-30 s tolera la espera del lote.
- **Que Claude calcule ETAs o tarifas**: viola el principio de la especificación. Lo hace código
  determinista y Claude solo lo comunica.

## Consecuencias

- Los evals (`pnpm evals`) prueban el sistema con Claude guionado. Falta un eval con el modelo real en
  staging (fase 2), con conversaciones grabadas y aprobadas por operaciones.
- Las acciones IAM exactas del endpoint Mantle quedan por confirmar en la cuenta (docs/pendientes.md).
