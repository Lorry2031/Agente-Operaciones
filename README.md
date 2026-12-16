# Agente de Operaciones de Lorry

Atiende por WhatsApp las novedades de llantas en vía, despacha carros talleres propios o aliados,
hace seguimiento hasta el cierre y entrega un resumen a los coordinadores.

**Principio de diseño:** el modelo (Claude en Amazon Bedrock) conversa y extrae datos; las reglas de
negocio, los tiempos y las aprobaciones los decide código determinístico y probado.

## Estado

- **Fase 0 (base): lista.** Ingreso de webhooks con firma verificada, auditoría, deduplicación, SQS FIFO,
  DynamoDB, importador CSV, simulador e infraestructura CDK.
- Fase 1 (MVP copiloto): siguiente.

## Estructura

```
infra/                 AWS CDK: stacks Data, Messaging, Observability (us-east-1)
packages/domain        Estados del caso, configuración, esquemas (zod)
packages/channels      MessagingChannel (WhatsApp Cloud API), guardián de destinatarios, VoiceChannel (stub)
packages/providers     DirectoryProvider (CSV → DynamoDB; luego MCP), EtaProvider
packages/rules         Motor de reglas puro (fase 1)
services/ingress       Webhook: firma, S3, deduplicación, SQS FIFO
services/agent-worker  Consumidor de la cola (fase 1: conversación con Claude + tools)
services/importer      Carga del directorio desde CSV en S3
services/actions       Lambdas invocadas por Step Functions (fase 1)
workflows/             Definición de Step Functions (fase 1)
tools/simulator        CLI para simular conductor, carro taller, aliado y coordinador
evals/                 Escenarios de conversación (fase 1)
docs/                  ADRs, plantillas de WhatsApp, formato CSV, runbook, pendientes
```

## Comandos

```bash
pnpm install
pnpm test            # todas las pruebas
pnpm typecheck
pnpm lint
pnpm sim             # ayuda del simulador
pnpm synth           # sintetiza CloudFormation (empaqueta las Lambdas)
```

Ver `docs/runbook.md` para despliegue y operación, y `docs/adr/` para las decisiones.

## Seguridad

- Sin credenciales en el repositorio: Secrets Manager.
- El envío saliente arranca en `dry-run`; `live` solo se permite en producción.
- Teléfonos seudonimizados en logs (Ley 1581).
