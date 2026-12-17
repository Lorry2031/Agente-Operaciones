import type { CaseStatus } from "@lorry/domain";
import type { EscalationKind, EscalationOption, EscalationState, StaffTarget } from "../escalation.js";
import type { AllyCandidate } from "../ranking.js";
import type { TariffLike } from "../tariff.js";
import type { EscalationReason } from "../triage.js";
import type { ApprovalReason } from "../approval.js";

export type WorkflowPhase =
  /** Conversación de diagnóstico; todavía no se busca recurso. */
  | "PRE_DISPATCH"
  | "WORKSHOP_SEARCH"
  | "ALLY_SEARCH"
  /** Hay un escalamiento abierto que bloquea el avance (aprobación o decisión). */
  | "AWAITING_DECISION"
  /** Un coordinador tomó el caso; el agente le pregunta periódicamente si ya se resolvió. */
  | "HUMAN_OWNED"
  | "EN_ROUTE"
  | "ON_SITE"
  | "AWAITING_CONFIRMATION"
  | "AWAITING_RATING"
  | "DONE";

export interface ResourceRef {
  type: "WORKSHOP" | "ALLY";
  id: string;
  name: string;
  phone: string;
}

export interface WorkshopCandidate {
  workshopId: string;
  name: string;
  phone: string;
  /** RELEASED: se le avisó que ya no se necesita. */
  status: "PENDING" | "CONFIRMED" | "DECLINED" | "RELEASED";
  repliedAt?: number;
  /** Tiempo de llegada calculado con la ubicación que compartió el carro taller. */
  etaSeconds?: number;
}

export interface WorkshopSearch {
  startedAt: number;
  firstConfirmationAt?: number;
  reminderAt?: number;
  callRounds: number;
  lastCallAt?: number;
  directorAt?: number;
  closed: boolean;
}

export interface AllyAttempt {
  allyId: string;
  offeredAt: number;
  outcome?: "ACCEPTED" | "REJECTED" | "TIMEOUT" | "WITHDRAWN";
  decidedAt?: number;
  approvedBy?: string;
}

export interface Assignment {
  resource: ResourceRef;
  tariffCop: number;
  etaSeconds?: number;
  assignedAt: number;
  expectedArrivalAt: number;
  lateNotifiedAt?: number;
  approvedBy?: string;
}

export interface PendingCandidate {
  resource: ResourceRef;
  tariffCop: number;
  etaSeconds?: number;
  approvalReasons: ApprovalReason[];
}

export interface WorkflowState {
  caseId: string;
  phase: WorkflowPhase;
  status: CaseStatus;
  createdAt: number;
  staff: StaffTarget[];
  /** Última actividad de la conversación (mensaje del conductor o respuesta del agente). */
  lastActivityAt: number;
  /**
   * Espera de evidencia: solo faltan las fotos de llanta y placa. Sin ellas no se despacha; al vencer
   * se recuerda al conductor y luego se cierra el caso (config.photos).
   */
  evidenceWait?: { since: number; reminded: boolean };
  /** Por qué se cerró, cuando no es el cierre normal. */
  closeReason?: "NO_EVIDENCE";

  serviceCode?: string;
  isTireChange: boolean;
  dispatchStartedAt?: number;
  dispatchWithoutPhotos: boolean;
  workshopTariff: TariffLike | null;
  workshops: WorkshopCandidate[];
  workshopSearch?: WorkshopSearch;
  allies: AllyCandidate[];
  allyAttempts: AllyAttempt[];
  /** Rechazos o silencios de aliados desde la última intervención del coordinador. */
  allyStrikes: number;

  escalation?: EscalationState;
  escalationCount: number;
  /** Fase a la que se vuelve cuando el coordinador elige CONTINUE. */
  resumePhase?: WorkflowPhase;
  pending?: PendingCandidate;
  overrides: Partial<Record<EscalationReason, true>>;
  humanOwner?: StaffTarget;
  humanOwnedSince?: number;
  humanCheckAt?: number;

  assignment?: Assignment;
  assignmentHistory: Assignment[];
  onSiteAt?: number;
  lastPhotoReminderAt?: number;
  photoReminders: number;
  finalPhotoAt?: number;
  finalPhotoMissing: boolean;
  confirmationRequestedAt?: number;
  closeReminders: number;
  closedAt?: number;
  closedBy?: "DRIVER" | "STAFF";
  rating?: number;

  lastDriverUpdateAt: number;
  reassignments: number;
  humanInvolved: boolean;
  urgentAlerts: number;
}

/** Destinatario de un mensaje. El conductor se resuelve con los datos del caso. */
export type Recipient = { kind: "DRIVER" } | { kind: "PHONE"; phone: string; name?: string };

/**
 * Intención de mensaje: el motor de reglas decide QUÉ comunicar; el paquete de plantillas decide
 * CÓMO (texto o plantilla aprobada por Meta) con los datos del caso.
 */
export type MessageIntent =
  | { kind: "WORKSHOP_AVAILABILITY_QUERY" }
  | { kind: "WORKSHOP_LOCATION_REQUEST" }
  | { kind: "RESOURCE_REMINDER" }
  | { kind: "DIRECTOR_LOCATE_WORKSHOPS"; minutesWaited: number; allyAtMinute: number }
  | { kind: "WORKSHOP_NOT_NEEDED" }
  | { kind: "WORKSHOP_ORDER"; tariffCop: number }
  | { kind: "ALLY_ORDER"; tariffCop: number }
  | { kind: "ORDER_EXPIRED" }
  | { kind: "RESOURCE_STATUS_QUERY" }
  | { kind: "RESOURCE_FINAL_PHOTO_REMINDER" }
  | { kind: "RESOURCE_DRIVER_NOT_ROLLING" }
  | { kind: "RESOURCE_CASE_CLOSED" }
  | { kind: "RESOURCE_CASE_CANCELLED" }
  | { kind: "STAFF_ESCALATION"; escalation: EscalationState; reminder: boolean }
  | { kind: "STAFF_ALERT"; reason: EscalationReason; detail?: string }
  | { kind: "STAFF_DECISION_ACK"; optionLabel: string }
  | { kind: "STAFF_ALREADY_RESOLVED" }
  | { kind: "DRIVER_UPDATE"; stage: "SEARCHING" | "APPROVAL" | "ESCALATED" }
  | { kind: "DRIVER_CONTINUE" }
  | { kind: "DRIVER_REASSIGNING" }
  | {
      kind: "DRIVER_ASSIGNED";
      resourceType: ResourceRef["type"];
      resourceName: string;
      resourcePhone: string;
      etaMinutes: number | null;
    }
  | { kind: "DRIVER_DELAY" }
  | { kind: "DRIVER_RESOURCE_ARRIVED" }
  | { kind: "DRIVER_CONFIRM_ROLLING"; reminder: boolean }
  | { kind: "DRIVER_NOT_ROLLING_ACK" }
  | { kind: "DRIVER_RATING_REQUEST" }
  | { kind: "DRIVER_CLOSED" }
  | { kind: "DRIVER_HUMAN_HANDLING"; staffName?: string }
  | { kind: "DRIVER_CANCELLED" }
  | { kind: "DRIVER_EVIDENCE_REMINDER"; closeInMinutes: number }
  | { kind: "DRIVER_CLOSED_NO_EVIDENCE" };

export type WorkflowAction =
  | { type: "MESSAGE"; to: Recipient; intent: MessageIntent }
  | { type: "CALL"; to: string; purpose: "WORKSHOP_INSIST" | "DIRECTOR_LOCATE" | "STAFF_ESCALATION" }
  | { type: "SET_STATUS"; status: CaseStatus }
  | { type: "LOG"; event: string; data?: Record<string, unknown> }
  | { type: "ALERT"; code: "NO_STAFF_AVAILABLE" }
  /** Resumen de cierre a los coordinadores de mantenimiento (sección 3.8). */
  | { type: "CLOSE_SUMMARY" }
  /** Pide al motor reevaluar el despacho con los datos actuales (sin LLM). */
  | { type: "REEVALUATE" };

export type WorkflowEvent =
  | { type: "TIMER" }
  /** Hubo conversación con el conductor. */
  | { type: "CONVERSATION_PROGRESS"; status?: "IDENTIFICANDO" | "DIAGNOSTICANDO" }
  /** Solo faltan las fotos: arranca la espera de evidencia (idempotente). */
  | { type: "AWAITING_EVIDENCE"; since: number }
  /** Llegaron las fotos de llanta y placa: se detiene la espera. */
  | { type: "EVIDENCE_RECEIVED" }
  | {
      type: "OPEN_ESCALATION";
      kind: EscalationKind;
      reason: EscalationReason;
      detail?: string;
      staff?: StaffTarget[];
    }
  | {
      type: "START_DISPATCH";
      serviceCode: string;
      isTireChange: boolean;
      dispatchWithoutPhotos: boolean;
      workshops: Array<{ workshopId: string; name: string; phone: string }>;
      workshopTariff: TariffLike | null;
      allies: AllyCandidate[];
      staff?: StaffTarget[];
    }
  | { type: "WORKSHOP_REPLY"; phone: string; available: boolean; etaSeconds?: number }
  | { type: "WORKSHOP_ORDER_REPLY"; phone: string; accepted: boolean }
  | { type: "ALLY_REPLY"; phone: string; accepted: boolean }
  | { type: "STAFF_DECISION"; phone: string; optionId: string }
  | { type: "RESOURCE_ARRIVED"; phone: string }
  | { type: "FINAL_PHOTO"; phone: string }
  | { type: "DRIVER_CONFIRMATION"; rolling: boolean }
  | { type: "DRIVER_RATING"; rating: number }
  | { type: "CANCEL"; reason: string };

export interface WorkflowResult {
  state: WorkflowState;
  actions: WorkflowAction[];
  /** Próximo momento en que el workflow debe despertar aunque no llegue nada. null solo si terminó. */
  wakeAt: number | null;
  /** Motivo si el evento no aplica en el estado actual (se informa a quien lo originó). */
  rejected?: string;
}

export type { EscalationOption };
