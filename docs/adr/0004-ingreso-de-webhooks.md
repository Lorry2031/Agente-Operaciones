# ADR-0004: Ingreso de webhooks: verificar, auditar, deduplicar y encolar

- Estado: aceptado
- Fecha: 2026-12-16

## Decisión

- **API Gateway HTTP API** (no REST API) → Lambda de ingreso → **SQS FIFO** → agent-worker.
- El ingreso solo: verifica `X-Hub-Signature-256` sobre el cuerpo crudo (si falla, 401 sin persistir);
  guarda el webhook crudo en S3 (`raw/whatsapp/year=/month=/day=/`); deduplica por `message_id` con
  escritura condicional en DynamoDB (TTL de 7 días); encola con `MessageGroupId = teléfono`.
- Si el encolado falla se libera la deduplicación y se responde 500 para que Meta reintente.
- Webhooks firmados con forma desconocida: 200 (para que Meta no reintente) y quedan en S3 para revisión.
- Throttling en la etapa del API (50 rps, ráfaga de 100) como protección básica.

## Por qué

- HTTP API cuesta ~70% menos que REST API y cubre lo necesario para webhooks.
- La deduplicación de SQS FIFO dura solo 5 minutos y Meta reintenta durante horas: hace falta una
  segunda barrera con TTL largo. Se mantiene también la de SQS (hash del message_id).
- Responder rápido (< 1 s) evita los reintentos de Meta por lentitud: nada de Claude ni de Meta en el
  ingreso.
- Orden por conversación: los mensajes de un mismo teléfono se procesan en serie; si uno falla, el
  worker devuelve también los siguientes del mismo grupo para no desordenar la conversación.

## Alternativas descartadas

- **Lambda Function URL**: más barata, pero sin throttling ni rutas; WAF/limitación quedaría por fuera.
- **Procesar en el mismo request**: lento y frágil ante reintentos.
