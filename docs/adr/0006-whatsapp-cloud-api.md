# ADR-0006: WhatsApp Cloud API directa, detrás de MessagingChannel, con guardián de destinatarios

- Estado: aceptado
- Fecha: 2026-12-16

## Decisión

- Meta WhatsApp Cloud API directa (sin BSP): menor costo, sin intermediario.
- Todo el sistema depende de la interfaz `MessagingChannel` (`packages/channels`); Cloud API es un
  adaptador intercambiable.
- `GuardedMessagingChannel` envuelve el canal real. Modos: `dry-run` (por defecto, no envía nada),
  `allowlist` (solo números de prueba), `live` (solo prod, bloqueado por CDK en otros entornos).
- Versión de Graph API configurable. Tokens en Secrets Manager.
- Mensajes iniciados por el negocio fuera de la ventana de 24 h usan plantillas aprobadas
  (ver `docs/whatsapp-templates.md`). Los botones llevan referencias cortas, nunca task tokens.

## Alternativas descartadas

- **Twilio / 360dialog (BSP)**: simplifican el alta pero cobran por mensaje encima de Meta y agregan un
  intermediario. Twilio se usará solo para voz (fase 3).
