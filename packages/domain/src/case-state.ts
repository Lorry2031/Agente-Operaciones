/**
 * Máquina de estados del caso (sección 4.3).
 *
 * Flujo principal:
 *   NUEVO → IDENTIFICANDO → DIAGNOSTICANDO → (APROBACION_PENDIENTE) → BUSCANDO_CARRO_TALLER
 *   → BUSCANDO_ALIADO → ASIGNADO → EN_CAMINO → EN_SITIO → TERMINADO_SIN_CONFIRMAR → CERRADO
 *
 * Estados transversales: ESCALADO (un humano decide) y CANCELADO (terminal).
 *
 * Las transiciones se declaran explícitamente; cualquier otra se rechaza con InvalidTransitionError.
 * El LLM nunca cambia el estado directamente: las tools llaman a `transition`, que valida.
 */

export const CASE_STATUSES = [
  "NUEVO",
  "IDENTIFICANDO",
  "DIAGNOSTICANDO",
  "APROBACION_PENDIENTE",
  "BUSCANDO_CARRO_TALLER",
  "BUSCANDO_ALIADO",
  "ASIGNADO",
  "EN_CAMINO",
  "EN_SITIO",
  "TERMINADO_SIN_CONFIRMAR",
  "CERRADO",
  "ESCALADO",
  "CANCELADO",
] as const;

export type CaseStatus = (typeof CASE_STATUSES)[number];

export const TERMINAL_STATUSES: ReadonlySet<CaseStatus> = new Set(["CERRADO", "CANCELADO"]);

/** Estados desde los que se puede escalar a un coordinador. */
const ESCALATABLE: CaseStatus[] = [
  "NUEVO",
  "IDENTIFICANDO",
  "DIAGNOSTICANDO",
  "APROBACION_PENDIENTE",
  "BUSCANDO_CARRO_TALLER",
  "BUSCANDO_ALIADO",
  "ASIGNADO",
  "EN_CAMINO",
  "EN_SITIO",
  "TERMINADO_SIN_CONFIRMAR",
];

/**
 * Transiciones válidas. ESCALADO y CANCELADO se agregan abajo para todos los estados no terminales.
 * Desde ESCALADO el coordinador puede devolver el caso a cualquier punto operativo del flujo.
 */
const BASE_TRANSITIONS: Record<CaseStatus, CaseStatus[]> = {
  NUEVO: ["IDENTIFICANDO"],
  IDENTIFICANDO: ["DIAGNOSTICANDO"],
  // Desde diagnóstico se pide aprobación o se busca recurso; directo a aliado si ningún carro taller
  // presta el servicio o no hay carros talleres activos.
  DIAGNOSTICANDO: ["APROBACION_PENDIENTE", "BUSCANDO_CARRO_TALLER", "BUSCANDO_ALIADO"],
  // Aprobado: busca recurso o, si la aprobación fue sobre un recurso ya elegido, asigna.
  APROBACION_PENDIENTE: ["BUSCANDO_CARRO_TALLER", "BUSCANDO_ALIADO", "ASIGNADO"],
  // Un carro taller confirma → ASIGNADO (o aprobación en copiloto); minuto 10 sin confirmación → aliado.
  BUSCANDO_CARRO_TALLER: ["ASIGNADO", "APROBACION_PENDIENTE", "BUSCANDO_ALIADO"],
  BUSCANDO_ALIADO: ["ASIGNADO", "APROBACION_PENDIENTE"],
  // El recurso asignado puede caerse: se vuelve a buscar.
  ASIGNADO: ["EN_CAMINO", "EN_SITIO", "BUSCANDO_CARRO_TALLER", "BUSCANDO_ALIADO"],
  EN_CAMINO: ["EN_SITIO", "BUSCANDO_CARRO_TALLER", "BUSCANDO_ALIADO"],
  EN_SITIO: ["TERMINADO_SIN_CONFIRMAR"],
  // Si el conductor dice que el vehículo no rueda, el recurso vuelve a sitio.
  TERMINADO_SIN_CONFIRMAR: ["CERRADO", "EN_SITIO"],
  ESCALADO: [
    "DIAGNOSTICANDO",
    "APROBACION_PENDIENTE",
    "BUSCANDO_CARRO_TALLER",
    "BUSCANDO_ALIADO",
    "ASIGNADO",
    "EN_CAMINO",
    "EN_SITIO",
    "TERMINADO_SIN_CONFIRMAR",
    "CERRADO",
  ],
  CERRADO: [],
  CANCELADO: [],
};

function buildTransitions(): Record<CaseStatus, ReadonlySet<CaseStatus>> {
  const result = {} as Record<CaseStatus, ReadonlySet<CaseStatus>>;
  for (const status of CASE_STATUSES) {
    const targets = new Set(BASE_TRANSITIONS[status]);
    if (ESCALATABLE.includes(status)) targets.add("ESCALADO");
    if (!TERMINAL_STATUSES.has(status)) targets.add("CANCELADO");
    result[status] = targets;
  }
  return result;
}

export const CASE_TRANSITIONS: Readonly<Record<CaseStatus, ReadonlySet<CaseStatus>>> = buildTransitions();

export class InvalidTransitionError extends Error {
  constructor(
    readonly from: CaseStatus,
    readonly to: CaseStatus,
  ) {
    super(`Transición inválida del caso: ${from} → ${to}`);
    this.name = "InvalidTransitionError";
  }
}

export function canTransition(from: CaseStatus, to: CaseStatus): boolean {
  return CASE_TRANSITIONS[from].has(to);
}

/** Devuelve el nuevo estado o lanza InvalidTransitionError. */
export function transition(from: CaseStatus, to: CaseStatus): CaseStatus {
  if (!canTransition(from, to)) throw new InvalidTransitionError(from, to);
  return to;
}

export function isTerminal(status: CaseStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}
