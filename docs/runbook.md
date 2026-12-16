# Runbook de operación (fase 0)

## Requisitos

- Node.js 22 (`.nvmrc`), pnpm 10 (`corepack enable`).
- Cuenta AWS de staging con credenciales de despliegue (las gestiona Lorry/Infinity Tech; nunca en el repo).

## Desarrollo local

```bash
pnpm install
pnpm typecheck && pnpm lint && pnpm test
pnpm sim directorio                 # valida los CSV de ejemplo
pnpm sim escenario duplicados       # escenarios: duplicados, identificacion, contenidos, firma
pnpm sim repl                       # conversación interactiva como cualquier actor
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
6. Bedrock: habilitar el acceso al modelo de Claude en la consola de Bedrock (us-east-1) antes de la fase 1.
7. Confirmar la suscripción de correo de las alarmas (SNS).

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

## Datos personales (Ley 1581)

- Logs: teléfonos seudonimizados (`ph_<hash>_<últimos 4>`), sin nombres ni contenido de mensajes.
- Retención: eventos crudos 400 días; mensajes 365 días (TTL); logs 90 días; fotos y audios en `media/`
  conservados como soporte contable, **plazo final pendiente de validación legal**.
