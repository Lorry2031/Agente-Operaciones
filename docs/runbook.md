# Runbook de operación

## Requisitos

- Node.js 22 (`.nvmrc`), pnpm 10 (`corepack enable`).
- Cuenta AWS de staging con credenciales de despliegue (las gestiona Lorry/Infinity Tech; nunca en el repo).

## Desarrollo local

```bash
pnpm install
pnpm typecheck && pnpm lint && pnpm test
pnpm sim directorio                 # valida los CSV de ejemplo
pnpm sim escenario duplicados       # escenarios: duplicados, identificacion, contenidos, firma
pnpm evals                          # los 10 escenarios de la fase 1
pnpm sim repl                       # motor real con tiempo virtual: /datos, /despachar, /tiempo 10, /estado
pnpm sim repl --bedrock             # además conversa Claude en Bedrock (credenciales AWS locales)
```

## Primer despliegue en staging

1. `cd infra && npx cdk bootstrap aws://<cuenta>/us-east-1` (una sola vez por cuenta).
2. `pnpm --filter @lorry/infra exec cdk deploy --all -c stage=staging -c alarmEmail=<correo>`.
3. Cargar el **appSecret** de Meta en el secreto `lorry/staging/meta-webhook` (Secrets Manager); el
   `verifyToken` ya viene generado: copiarlo.
4. En Meta for Developers → App → WhatsApp → Configuración: URL de callback = salida `WebhookUrl` del
   stack Messaging; token de verificación = `verifyToken`; suscribir el campo `messages`.
5. Usar el **número de prueba** de Meta y registrar ahí solo teléfonos del equipo. El envío saliente
   queda en `dry-run` (`OUTBOUND_MODE`); pasar a `allowlist` requiere aprobación explícita.
6. Bedrock: habilitar el acceso a los modelos de Claude en la consola de Bedrock (us-east-1).
   Verificar que el worker puede invocarlo (ver «Pendientes de verificación» abajo).
7. Confirmar la suscripción de correo de las alarmas (SNS).
8. WhatsApp saliente: cargar en `lorry/staging/whatsapp-api` el `accessToken` del usuario de sistema y el
   `phoneNumberId` del número de prueba. Mientras tengan el marcador `REEMPLAZAR...` el canal no envía.
9. Registrar las plantillas de `docs/whatsapp-templates.md` en el WhatsApp Manager (categoría Utilidad,
   idioma es_CO) y esperar su aprobación. Sin plantillas aprobadas solo se puede escribir dentro de la
   ventana de 24 h.
10. Para probar con teléfonos del equipo: redesplegar con
    `-c outboundMode=allowlist -c outboundAllowlist=57300...,57301...` (**solo con aprobación explícita**).

### Parámetros operativos (tabla Config)

Los tiempos, el tope y el modo copiloto viven en la tabla Config, ítem `pk = "operational"`, atributo
`value` (mapa con la forma de `packages/domain/src/config.ts`). Se aplican en máximo 1 minuto sin
redesplegar. Un valor inválido se ignora (queda en logs) y se siguen usando los últimos válidos.
Ejemplo para salir del modo copiloto y subir el tope:

```json
{ "pk": "operational", "value": { "copilotMode": false, "approvalCap": { "amountCop": 250000 } } }
```

Prueba de humo contra staging:

```bash
SIM_META_APP_SECRET=<appSecret> pnpm sim enviar --de 15550100001 --texto "prueba" --url <WebhookUrl>
```

Esperado: `HTTP 200` con `enqueued: 1`; el mensaje aparece en la tabla Messages.

## Cargar el directorio

Subir cada CSV a `s3://<ImportsBucket>/imports/<entidad>/<fecha>.csv` (entidades en
`docs/data/csv-format.md`). Revisar `reports/<entidad>/<batch>.json`: si tiene errores, corregir el archivo
y volver a subirlo (mientras haya errores no se borra nada del directorio).

## Alarmas y qué hacer

| Alarma                        | Significado                                                             | Acción                                                                                                                                   |
| ----------------------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| InboundDlqNotEmpty            | Mensajes que fallaron 5 veces: **un conductor no está siendo atendido** | Revisar logs del worker por `messageId`; atender manualmente al conductor; reprocesar con _redrive_ de la DLQ cuando se corrija la causa |
| InboundQueueAge               | Mensajes esperando > 60 s                                               | Revisar errores/throttling del worker                                                                                                    |
| IngressErrors / WebhookApi5xx | Falla el webhook (Meta reintenta)                                       | Revisar logs del ingreso; validar secreto de Meta y permisos de S3/DynamoDB/SQS                                                          |
| WorkerErrors                  | Errores del worker                                                      | Revisar logs; si persiste, la DLQ se llenará                                                                                             |
| OverdueTimers                 | **Casos atascados**: un caso tiene un tiempo vencido sin atender        | El log `casos con el ciclo detenido` del monitor lista los ids. Ver la ejecución del caso en Step Functions; atender el caso a mano      |
| CaseCycleFailed               | Falló el ciclo de un caso (Decidir agotó reintentos)                    | Ese caso ya no avanza solo: avisar al coordinador de turno, revisar logs de `Decide` y atenderlo a mano                                  |
| DecideErrors                  | Errores repetidos al evaluar casos                                      | Revisar logs de `Decide` (configuración inválida, permisos, Dynamo)                                                                      |

## Datos personales (Ley 1581)

- Logs: teléfonos seudonimizados (`ph_<hash>_<últimos 4>`), sin nombres ni contenido de mensajes.
- Retención (propuesta, **pendiente de validación legal**):
  - Eventos crudos del webhook: 400 días.
  - Mensajes y turnos de conversación: 365 días (TTL).
  - Logs: 90 días.
  - Fotos y audios en `media/`: se conservan como soporte contable y pasan a acceso infrecuente a los
    90 días.
  - Transcripciones de audio: mismo plazo que los audios.
- Data lake (`events/`): solo ids de caso, estados y tiempos. Sin teléfonos ni textos de conversación.
- Claude recibe el nombre del conductor y lo que escribió, por necesidad del servicio. Bedrock no usa
  esos datos para entrenar.

## Pendientes de verificación en la cuenta

- Acciones IAM del endpoint Mantle de Bedrock (`bedrock-mantle:*` está acotado a esa familia). Tras el
  primer despliegue, revisar con IAM Access Analyzer y dejar solo las acciones usadas.
- Identificadores exactos de modelo (`LLM_MODEL_ID`, `LLM_FALLBACK_MODEL_ID`) habilitados en la cuenta.
