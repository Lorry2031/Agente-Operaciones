import type { OperationalConfig } from "@lorry/domain";

/** Lo mínimo de una tarifa del catálogo que hace falta para compararla con el tope. */
export interface TariffLike {
  tariffCop: number;
  includesVat: boolean;
  includesTravel: boolean;
}

export interface ComparableTariff {
  /** Valor en la misma base que el tope (con o sin IVA y desplazamiento, según la configuración). */
  comparableCop: number;
  /** Ajustes aplicados, para dejarlos visibles en la solicitud de aprobación. */
  adjustments: string[];
}

/**
 * Lleva una tarifa a la misma base del tope (sección 3.3: "el tope se compara contra la tarifa del
 * catálogo del recurso asignado"). Si el tope incluye IVA y la tarifa no, se suma; si el tope es sin
 * IVA y la tarifa lo incluye, se quita. Igual con el desplazamiento, usando un valor configurable.
 */
export function toComparableTariff(
  tariff: TariffLike,
  cap: OperationalConfig["approvalCap"],
): ComparableTariff {
  let value = tariff.tariffCop;
  const adjustments: string[] = [];
  if (cap.capIncludesVat && !tariff.includesVat) {
    value = Math.round(value * (1 + cap.vatRate));
    adjustments.push(`+IVA ${Math.round(cap.vatRate * 100)}%`);
  } else if (!cap.capIncludesVat && tariff.includesVat) {
    value = Math.round(value / (1 + cap.vatRate));
    adjustments.push(`-IVA ${Math.round(cap.vatRate * 100)}%`);
  }
  if (cap.capIncludesTravel && !tariff.includesTravel && cap.defaultTravelCop > 0) {
    value += cap.defaultTravelCop;
    adjustments.push(`+desplazamiento estimado $${cap.defaultTravelCop}`);
  }
  return { comparableCop: value, adjustments };
}

/** Dentro del tope: menor o igual (200.000 exacto está dentro). */
export function isWithinCap(tariff: TariffLike, cap: OperationalConfig["approvalCap"]): boolean {
  return toComparableTariff(tariff, cap).comparableCop <= cap.amountCop;
}
