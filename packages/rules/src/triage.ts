import type { OperationalConfig } from "@lorry/domain";

/**
 * Triage previo al despacho (tabla 3.3, filas de escalamiento). El modelo aporta los hechos
 * (extraídos de la conversación y de las fotos); este código decide qué hacer.
 *
 * Orden de precedencia: la seguridad primero, luego la voluntad del conductor, luego los datos.
 */

export type EscalationReason =
  | "ACCIDENT"
  | "RISK_TO_PEOPLE"
  | "DANGEROUS_SITE"
  | "HUMAN_REQUESTED"
  | "CUSTOMER_UPSET"
  | "PLATE_NOT_FOUND"
  | "NO_ACTIVE_CONTRACT"
  | "OUT_OF_CATALOG"
  | "PHOTO_INCONCLUSIVE"
  | "NO_LOCATION"
  | "APPROVAL_REQUIRED"
  | "NO_WORKSHOP_OR_ALLY"
  | "ALLIES_EXHAUSTED"
  | "LATE_ARRIVAL"
  | "NO_CLOSE_CONFIRMATION"
  | "DRIVER_REPORTS_NOT_ROLLING"
  | "OTHER";

export interface SafetyFacts {
  accident: boolean;
  riskToPeople: boolean;
  dangerousSite: boolean;
}

export type VehicleCheck = "UNKNOWN" | "FOUND_ACTIVE" | "NOT_FOUND" | "NO_CONTRACT";
export type ServiceCheck = "UNCLASSIFIED" | "IN_CATALOG" | "OUT_OF_CATALOG";

export interface TriageFacts {
  safety: SafetyFacts;
  humanRequested: boolean;
  customerUpset: boolean;
  vehicle: VehicleCheck;
  service: ServiceCheck;
  /** null = todavía no hay foto evaluada. */
  tirePhotoConclusive: boolean | null;
  /** Decisiones del coordinador que permiten continuar pese a una regla (ej. atender placa sin contrato). */
  overrides: Partial<Record<EscalationReason, true>>;
}

export type TriageOutcome =
  /** Accidente o riesgo: escalar de inmediato y seguir acompañando al conductor. */
  | { action: "ESCALATE_URGENT"; reason: EscalationReason }
  /** El conductor pide una persona o está molesto: transferir al coordinador. */
  | { action: "TRANSFER"; reason: EscalationReason }
  /** Falta un requisito de negocio: el coordinador decide. */
  | { action: "ESCALATE"; reason: EscalationReason }
  | { action: "PROCEED" };

export function triage(facts: TriageFacts): TriageOutcome {
  const o = facts.overrides;
  const { safety } = facts;
  if (safety.accident && !o.ACCIDENT) return { action: "ESCALATE_URGENT", reason: "ACCIDENT" };
  if (safety.riskToPeople && !o.RISK_TO_PEOPLE)
    return { action: "ESCALATE_URGENT", reason: "RISK_TO_PEOPLE" };
  if (safety.dangerousSite && !o.DANGEROUS_SITE)
    return { action: "ESCALATE_URGENT", reason: "DANGEROUS_SITE" };
  if (facts.humanRequested && !o.HUMAN_REQUESTED) return { action: "TRANSFER", reason: "HUMAN_REQUESTED" };
  if (facts.customerUpset && !o.CUSTOMER_UPSET) return { action: "TRANSFER", reason: "CUSTOMER_UPSET" };
  if (facts.vehicle === "NOT_FOUND" && !o.PLATE_NOT_FOUND)
    return { action: "ESCALATE", reason: "PLATE_NOT_FOUND" };
  if (facts.vehicle === "NO_CONTRACT" && !o.NO_ACTIVE_CONTRACT)
    return { action: "ESCALATE", reason: "NO_ACTIVE_CONTRACT" };
  if (facts.service === "OUT_OF_CATALOG" && !o.OUT_OF_CATALOG)
    return { action: "ESCALATE", reason: "OUT_OF_CATALOG" };
  if (facts.tirePhotoConclusive === false && !o.PHOTO_INCONCLUSIVE)
    return { action: "ESCALATE", reason: "PHOTO_INCONCLUSIVE" };
  return { action: "PROCEED" };
}

/** Datos que deben estar completos antes de iniciar el despacho (sección 3.2). */
export interface ReadinessFacts {
  vehicle: VehicleCheck;
  service: ServiceCheck;
  hasLocation: boolean;
  incidentType: boolean;
  tirePosition: boolean;
  hasSpareKnown: boolean;
  safeLocationKnown: boolean;
  passengersOrCargoKnown: boolean;
  hasTirePhoto: boolean;
  hasPlatePhoto: boolean;
  /** Un coordinador autorizó despachar sin fotos (botón «Despachar igual»). */
  evidenceWaived: boolean;
  overrides: Partial<Record<EscalationReason, true>>;
}

export type MissingItem =
  | "PLATE"
  | "LOCATION"
  | "INCIDENT_TYPE"
  | "TIRE_POSITION"
  | "HAS_SPARE"
  | "SAFE_LOCATION"
  | "PASSENGERS_OR_CARGO"
  | "SERVICE"
  | "TIRE_PHOTO"
  | "PLATE_PHOTO";

export interface Readiness {
  ready: boolean;
  /** En el orden en que conviene pedirlos: seguridad y ubicación primero (sección 6). */
  missing: MissingItem[];
  /** Se despacha sin fotos por autorización de un coordinador: queda marcado en el resumen. */
  dispatchWithoutPhotos: boolean;
  /** Solo faltan fotos: corre la espera de evidencia (recordatorio y cierre). */
  onlyPhotosMissing: boolean;
}

export function dispatchReadiness(f: ReadinessFacts, config: Pick<OperationalConfig, "photos">): Readiness {
  const missing: MissingItem[] = [];
  const vehicleOk =
    f.vehicle === "FOUND_ACTIVE" ||
    (f.vehicle === "NOT_FOUND" && !!f.overrides.PLATE_NOT_FOUND) ||
    (f.vehicle === "NO_CONTRACT" && !!f.overrides.NO_ACTIVE_CONTRACT);
  if (!f.hasLocation) missing.push("LOCATION");
  if (!vehicleOk) missing.push("PLATE");
  if (!f.incidentType) missing.push("INCIDENT_TYPE");
  if (!f.tirePosition) missing.push("TIRE_POSITION");
  if (!f.safeLocationKnown) missing.push("SAFE_LOCATION");
  if (!f.hasSpareKnown) missing.push("HAS_SPARE");
  if (!f.passengersOrCargoKnown) missing.push("PASSENGERS_OR_CARGO");
  if (f.service !== "IN_CATALOG") missing.push("SERVICE");

  const otherMissing = missing.length;
  const photosMissing: MissingItem[] = [];
  if (!f.hasTirePhoto) photosMissing.push("TIRE_PHOTO");
  if (!f.hasPlatePhoto) photosMissing.push("PLATE_PHOTO");
  const photosRequired = config.photos.requiredBeforeDispatch && photosMissing.length > 0;
  const dispatchWithoutPhotos = photosRequired && f.evidenceWaived;
  if (photosRequired && !f.evidenceWaived) missing.push(...photosMissing);
  return {
    ready: missing.length === 0,
    missing,
    dispatchWithoutPhotos,
    onlyPhotosMissing: otherMissing === 0 && missing.length > 0,
  };
}
