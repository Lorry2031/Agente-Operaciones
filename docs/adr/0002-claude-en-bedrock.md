# ADR-0002: Claude vía Amazon Bedrock en us-east-1

- Estado: aceptado
- Fecha: 2026-12-16

## Contexto

El agente conversa con Claude usando tool use. El stack corporativo es AWS y la regla es evitar
herramientas aisladas.

## Decisión

- Claude se consume por **Amazon Bedrock**, con el cliente `AnthropicBedrockMantle` de
  `@anthropic-ai/bedrock-sdk` (API de Mensajes sobre Bedrock).
- Modelo configurable por variable de entorno `LLM_MODEL_ID`; valor inicial `anthropic.claude-sonnet-5-5`
  (equilibrio latencia/costo/razonamiento, según el requisito 4.1).
- Región **us-east-1** para toda la solución.
- El cliente queda detrás de una interfaz `LlmClient` en el agent-worker (fase 1), para poder cambiar a la
  API directa de Anthropic sin tocar la orquestación.

## Por qué

- Facturación consolidada en la cuenta AWS de Lorry, autenticación con IAM (sin API key que custodiar),
  datos dentro de AWS y trazas en CloudWatch.
- us-east-1: mayor disponibilidad de modelos en Bedrock y menor costo; la latencia desde Colombia es
  aceptable para mensajería.

## Alternativas descartadas

- **API directa de Anthropic**: recibe funciones nuevas antes, pero agrega un proveedor y un secreto
  más. Queda como alternativa detrás de la interfaz.
- **sa-east-1 (São Paulo)**: no aporta beneficio de latencia relevante para WhatsApp y tiene menor
  catálogo de modelos.

## Consecuencias

- Habilitar el acceso al modelo en la consola de Bedrock de la cuenta (paso manual, ver runbook).
- Verificar en la fase 1 qué funciones de la API (caché de prompts, salidas estructuradas) están
  disponibles en Bedrock para el modelo elegido.
