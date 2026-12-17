# Agente de Operaciones de Lorry

Atiende por WhatsApp las novedades de llantas en vía, despacha carros talleres propios o aliados,
hace seguimiento hasta el cierre y entrega un resumen a los coordinadores.

**Principio de diseño:** el modelo (Claude en Amazon Bedrock) conversa y extrae datos; las reglas de
negocio, los tiempos y las aprobaciones los decide código determinístico y probado.

## Estado

- **Fase 0 (base): lista.** Ingreso de webhooks con firma verificada, auditoría, deduplicación, SQS FIFO,
  DynamoDB, importador CSV, simulador e infraestructura CDK.
- **Fase 1 (MVP copiloto): lista para staging.** Motor de reglas (3.3-3.7), plantillas (3.8),
  conversación con Claude y herramientas, ciclo por caso en Step Functions, data lake de eventos,
  alarma de casos atascados y 10 evals. Arranca en modo copiloto y con envío `dry-run`.
  Despliegue manual desde GitHub Actions con OIDC: ver [`docs/staging.md`](docs/staging.md).

## Estructura

```
infra/                 AWS CDK: stacks Data, Workflow, Messaging, Observability (us-east-1)
infra/bootstrap        Rol OIDC de GitHub para la cuenta de staging (CloudFormation, una sola vez)
packages/domain        Estados del caso, configuración, esquemas (zod)
packages/channels      MessagingChannel (WhatsApp Cloud API), guardián de destinatarios, VoiceChannel (stub)
packages/providers     DirectoryProvider (CSV → DynamoDB; luego MCP), EtaProvider
packages/rules         Motor de reglas puro: triage, aprobaciones, ranking, reductor del caso
packages/templates     Mensajes y plantillas de WhatsApp, payloads de botones, resumen de cierre
packages/engine        Motor de casos (puertos), enrutador determinista, sistema local
packages/aws           Adaptadores AWS: DynamoDB, Step Functions, EventBridge, S3, Transcribe
services/ingress       Webhook: firma, S3, deduplicación, SQS FIFO
services/agent-worker  Consumidor de la cola: enrutador + conversación con Claude y herramientas
services/importer      Carga del directorio desde CSV en S3
services/actions       Lambdas del ciclo del caso (decidir, esperar, monitor de atascados)
tools/simulator        CLI para simular conductor, carro taller, aliado y coordinador (motor real)
tools/evals            10 escenarios de punta a punta con Claude guionado
docs/                  ADRs, plantillas de WhatsApp, formato CSV, runbook, pendientes
```

## Comandos

```bash
pnpm install
pnpm test            # todas las pruebas
pnpm typecheck
pnpm lint
pnpm evals           # los 10 escenarios de la fase 1
pnpm sim             # ayuda del simulador
pnpm sim repl        # conversación con el motor real y tiempo virtual
pnpm synth           # sintetiza CloudFormation (empaqueta las Lambdas)
```

Ver `docs/runbook.md` para despliegue y operación, y `docs/adr/` para las decisiones.

## Seguridad

- Sin credenciales en el repositorio: Secrets Manager.
- El envío saliente arranca en `dry-run`; `live` solo se permite en producción.
- Teléfonos seudonimizados en logs (Ley 1581).
