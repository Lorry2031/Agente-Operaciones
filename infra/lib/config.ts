/**
 * Parámetros por entorno. Se leen del contexto de CDK (cdk.json o -c clave=valor).
 * Región us-east-1 (ADR-0002): disponibilidad de modelos de Claude en Bedrock y menor costo.
 */
export interface StageConfig {
  stage: string;
  region: string;
  account?: string;
  /** Correo para alarmas (SNS). Vacío: se crea el tópico sin suscripción. */
  alarmEmail: string;
  /** dry-run | allowlist | live. Nunca "live" fuera de producción (ADR-0006). */
  outboundMode: string;
  /** Números de prueba de Meta permitidos en modo allowlist (contexto outboundAllowlist, separados por coma). */
  outboundAllowlist: string[];
  rawEventRetentionDays: number;
  messageRetentionDays: number;
  /** Producción conserva datos al borrar el stack; staging los elimina. */
  isProduction: boolean;
}

type ContextReader = { tryGetContext(key: string): unknown };

export function readStageConfig(node: ContextReader): StageConfig {
  const stage = String(node.tryGetContext("stage") ?? "staging");
  const outboundMode = String(node.tryGetContext("outboundMode") ?? "dry-run");
  const isProduction = stage === "prod";
  if (!isProduction && outboundMode === "live") {
    throw new Error('outboundMode "live" solo se permite en prod: usa "allowlist" con números de prueba');
  }
  return {
    stage,
    region: "us-east-1",
    account: process.env.CDK_DEFAULT_ACCOUNT,
    alarmEmail: String(node.tryGetContext("alarmEmail") ?? ""),
    outboundMode,
    outboundAllowlist: String(node.tryGetContext("outboundAllowlist") ?? "")
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean),
    rawEventRetentionDays: Number(node.tryGetContext("rawEventRetentionDays") ?? 400),
    messageRetentionDays: Number(node.tryGetContext("messageRetentionDays") ?? 365),
    isProduction,
  };
}
