import type { OperationalConfig } from "@lorry/domain";
import { toComparableTariff, type TariffLike } from "./tariff.js";

/**
 * ¿El despacho de este recurso necesita aprobación del coordinador? (tabla 3.3)
 *
 * | Situación                                     | Resultado                 |
 * |-----------------------------------------------|---------------------------|
 * | Modo copiloto activo                          | Aprobación (COPILOT_MODE) |
 * | Cambio de llanta de inventario                | Aprobación (TIRE_CHANGE)  |
 * | Tarifa comparable > tope                      | Aprobación (OVER_CAP)     |
 * | En catálogo, ≤ tope, sin cambio de llanta     | Despacho autónomo         |
 *
 * Las demás filas de la tabla (fuera de catálogo, foto no concluyente, accidente, placa sin contrato,
 * aliados agotados, pedir humano) no son aprobaciones sino escalamientos: ver triage.ts y el workflow.
 */
export type ApprovalReason = "COPILOT_MODE" | "TIRE_CHANGE" | "OVER_CAP";

export interface ApprovalDecision {
  required: boolean;
  reasons: ApprovalReason[];
  comparableCop: number;
  adjustments: string[];
}

export function requiresApproval(
  candidate: { tariff: TariffLike; isTireChange: boolean },
  config: Pick<OperationalConfig, "copilotMode" | "approvalCap">,
): ApprovalDecision {
  const { comparableCop, adjustments } = toComparableTariff(candidate.tariff, config.approvalCap);
  const reasons: ApprovalReason[] = [];
  if (config.copilotMode) reasons.push("COPILOT_MODE");
  if (candidate.isTireChange) reasons.push("TIRE_CHANGE");
  if (comparableCop > config.approvalCap.amountCop) reasons.push("OVER_CAP");
  return { required: reasons.length > 0, reasons, comparableCop, adjustments };
}
