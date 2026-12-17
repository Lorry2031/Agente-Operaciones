import type { CaseStatus, GeoPoint, OperationalConfig } from "@lorry/domain";
import type { RecurrenceResult, SafetyFacts, ServiceCheck, VehicleCheck, WorkflowState } from "@lorry/rules";

/**
 * Hechos del caso que reúne la conversación (el LLM los extrae; las tools los validan y guardan).
 * El motor de reglas decide con ellos; nunca con texto libre.
 */
export interface CaseFacts {
  driverId?: string;
  driverName?: string;
  plate?: string;
  clientId?: string;
  clientName?: string;
  vehicleCheck: VehicleCheck;
  location?: GeoPoint & { address?: string; reference?: string };
  incidentType?: string;
  incidentSummary?: string;
  tirePosition?: string;
  tireSize?: string;
  hasSpare?: boolean;
  safeLocation?: boolean;
  passengersOrCargo?: string;
  safety: SafetyFacts;
  humanRequested: boolean;
  customerUpset: boolean;
  serviceCode?: string;
  serviceName?: string;
  serviceCheck: ServiceCheck;
  isTireChange: boolean;
  tirePhotoConclusive: boolean | null;
  photos: CasePhoto[];
  photosRequestedAt: number | null;
  /** Coordinador que autorizó despachar sin fotos («Despachar igual» tras un cierre sin evidencia). */
  evidenceWaivedBy?: string;
  /** Caso cerrado sin evidencia del que proviene este (trazabilidad). */
  previousCaseId?: string;
  observations: string[];
  clientAttributableCause?: string;
  recurrence?: RecurrenceResult;
}

export interface CasePhoto {
  kind: "TIRE" | "PLATE" | "FINAL" | "OTHER";
  /** Llave en S3 (bucket de medios); nunca la URL temporal de Meta. */
  key: string;
  at: number;
  from: "DRIVER" | "RESOURCE";
}

export interface CaseRecord {
  caseId: string;
  orderNumber: string;
  driverPhone: string;
  version: number;
  createdAt: number;
  updatedAt: number;
  workflow: WorkflowState;
  facts: CaseFacts;
  wakeAt: number | null;
  /** Task token de Step Functions mientras el ciclo del caso espera (ADR-0003). */
  waitToken?: string;
  /** Hasta cuándo espera ese token; si el motor necesita despertar antes, lo libera. */
  waitUntil?: number;
  statusHistory: Array<{ status: CaseStatus; at: number }>;
}

export function emptyFacts(): CaseFacts {
  return {
    vehicleCheck: "UNKNOWN",
    safety: { accident: false, riskToPeople: false, dangerousSite: false },
    humanRequested: false,
    customerUpset: false,
    serviceCheck: "UNCLASSIFIED",
    isTireChange: false,
    tirePhotoConclusive: null,
    photos: [],
    photosRequestedAt: null,
    observations: [],
  };
}

// ---------------------------------------------------------------------------------------------
// Puertos.
// ---------------------------------------------------------------------------------------------

export class VersionConflictError extends Error {
  constructor(readonly caseId: string) {
    super(`El caso ${caseId} cambió mientras se procesaba`);
    this.name = "VersionConflictError";
  }
}

export interface CaseRepository {
  nextOrderNumber(): Promise<string>;
  create(record: CaseRecord): Promise<void>;
  get(caseId: string): Promise<CaseRecord | null>;
  getByOrder(orderNumber: string): Promise<CaseRecord | null>;
  /** Caso abierto (no terminado) del conductor, si existe. */
  getOpenByDriver(phone: string): Promise<CaseRecord | null>;
  /** Guarda si la versión almacenada es `record.version - 1`; si no, VersionConflictError. */
  save(record: CaseRecord): Promise<void>;
  listOpen(): Promise<CaseRecord[]>;
}

/** Última vez que cada número nos escribió: define si la ventana de 24 h está abierta. */
export interface ContactActivity {
  recordInbound(phone: string, at: number): Promise<void>;
  lastInboundAt(phone: string): Promise<number | null>;
}

/** Caso en el que participa un recurso o coordinador (para enrutar texto libre sin botones). */
export interface ParticipantIndex {
  set(phone: string, caseId: string): Promise<void>;
  get(phone: string): Promise<string | null>;
  clear(phone: string, caseId: string): Promise<void>;
}

/** Avisa al ejecutor durable cuándo debe despertar el caso (Step Functions o reloj local). */
export interface WakeScheduler {
  schedule(record: CaseRecord, previousWakeAt: number | null): Promise<void>;
}

export interface MetricEvent {
  type: string;
  caseId: string;
  orderNumber: string;
  at: number;
  data?: Record<string, unknown>;
}

export interface MetricsPublisher {
  publish(events: MetricEvent[]): Promise<void>;
}

export interface Logger {
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
}

export interface ConfigSource {
  get(): Promise<OperationalConfig>;
}
