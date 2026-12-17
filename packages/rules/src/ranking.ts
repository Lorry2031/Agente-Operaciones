import type { Ally, CatalogEntry, OperationalConfig } from "@lorry/domain";
import { toComparableTariff, type TariffLike } from "./tariff.js";

export interface AllyCandidate {
  allyId: string;
  name: string;
  phone: string;
  etaSeconds: number;
  distanceMeters: number;
  tariff: TariffLike;
  comparableCop: number;
}

/**
 * Aliados que prestan el servicio según el catálogo, ordenados por tiempo de llegada y luego por
 * tarifa comparable (sección 3.5: "el aliado más cercano que preste el servicio según el catálogo").
 * No se descartan los que superan el tope: se proponen con aprobación (tabla 3.3).
 */
export function rankAllies(
  allies: Ally[],
  catalog: CatalogEntry[],
  etas: Map<string, { etaSeconds: number; distanceMeters: number }>,
  config: Pick<OperationalConfig, "approvalCap">,
): AllyCandidate[] {
  const tariffs = new Map(catalog.filter((c) => c.providerType === "ALLY").map((c) => [c.providerId, c]));
  const out: AllyCandidate[] = [];
  for (const ally of allies) {
    const entry = tariffs.get(ally.allyId);
    const eta = etas.get(ally.allyId);
    if (!ally.active || !entry || !eta) continue;
    out.push({
      allyId: ally.allyId,
      name: ally.name,
      phone: ally.phone,
      etaSeconds: eta.etaSeconds,
      distanceMeters: eta.distanceMeters,
      tariff: entry,
      comparableCop: toComparableTariff(entry, config.approvalCap).comparableCop,
    });
  }
  return out.sort((a, b) => a.etaSeconds - b.etaSeconds || a.comparableCop - b.comparableCop);
}

/** Tarifa de los carros talleres para el servicio ("*" aplica a todos). null si no lo prestan. */
export function workshopTariff(catalog: CatalogEntry[], workshopId?: string): CatalogEntry | null {
  const forWorkshops = catalog.filter((c) => c.providerType === "WORKSHOP");
  return (
    (workshopId ? forWorkshops.find((c) => c.providerId === workshopId) : undefined) ??
    forWorkshops.find((c) => c.providerId === "*") ??
    null
  );
}
