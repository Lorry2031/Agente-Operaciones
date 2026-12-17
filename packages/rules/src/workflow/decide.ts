import { CASE_TRANSITIONS, type CaseStatus, type OperationalConfig } from "@lorry/domain";
import { requiresApproval } from "../approval.js";
import {
  advanceEscalation,
  escalationWakeAt,
  resolveEscalation,
  startEscalation,
  type EscalationAction,
  type EscalationKind,
  type EscalationOption,
  type StaffTarget,
} from "../escalation.js";
import type { AllyCandidate } from "../ranking.js";
import type { TariffLike } from "../tariff.js";
import type { EscalationReason } from "../triage.js";
import type {
  MessageIntent,
  Recipient,
  ResourceRef,
  WorkflowAction,
  WorkflowEvent,
  WorkflowPhase,
  WorkflowResult,
  WorkflowState,
  WorkshopCandidate,
} from "./types.js";

/**
 * Reductor del caso: `decide(estado, evento, contexto) → { estado, acciones, wakeAt }`.
 *
 * Es la única pieza que decide tiempos, secuencia de recursos, aprobaciones y escalamientos
 * (secciones 3.3, 3.5, 3.6 y 3.7). Es puro: no hace I/O ni lee el reloj; el ejecutor (Step Functions
 * en AWS, un bucle en memoria en el simulador) persiste el estado, ejecuta las acciones y vuelve a
 * llamar con TIMER en `wakeAt`. Invariante: todo caso no terminado tiene un `wakeAt`.
 *
 * Antes de aplicar cualquier evento se disparan los temporizadores vencidos, así el resultado no
 * depende de si el TIMER llegó antes o después que un mensaje casi simultáneo.
 */

export interface WorkflowContext {
  config: OperationalConfig;
  now: number;
}

export function initialWorkflowState(params: {
  caseId: string;
  now: number;
  staff: StaffTarget[];
}): WorkflowState {
  return {
    caseId: params.caseId,
    phase: "PRE_DISPATCH",
    status: "NUEVO",
    createdAt: params.now,
    staff: params.staff,
    lastActivityAt: params.now,
    isTireChange: false,
    dispatchWithoutPhotos: false,
    workshopTariff: null,
    workshops: [],
    allies: [],
    allyAttempts: [],
    allyStrikes: 0,
    escalationCount: 0,
    overrides: {},
    assignmentHistory: [],
    photoReminders: 0,
    finalPhotoMissing: false,
    closeReminders: 0,
    lastDriverUpdateAt: params.now,
    reassignments: 0,
    humanInvolved: false,
    urgentAlerts: 0,
  };
}

// ---------------------------------------------------------------------------------------------
// Contexto de ejecución: copia mutable del estado + acciones acumuladas. Desde afuera es puro.
// ---------------------------------------------------------------------------------------------

class Run {
  readonly s: WorkflowState;
  readonly actions: WorkflowAction[] = [];
  rejected?: string;

  constructor(
    state: WorkflowState,
    readonly cfg: OperationalConfig,
    readonly now: number,
  ) {
    this.s = structuredClone(state);
  }

  /** Cambia el estado del caso por el camino válido más corto, sin pasar por ESCALADO ni CANCELADO. */
  status(target: CaseStatus): void {
    for (const step of statusPath(this.s.status, target)) {
      this.actions.push({ type: "SET_STATUS", status: step });
      this.s.status = step;
    }
  }

  send(to: Recipient, intent: MessageIntent): void {
    this.actions.push({ type: "MESSAGE", to, intent });
  }

  driver(intent: MessageIntent): void {
    this.send({ kind: "DRIVER" }, intent);
    // Cualquier mensaje al conductor cuenta como actualización.
    this.s.lastDriverUpdateAt = this.now;
  }

  phone(phone: string, intent: MessageIntent, name?: string): void {
    this.send(name ? { kind: "PHONE", phone, name } : { kind: "PHONE", phone }, intent);
  }

  log(event: string, data?: Record<string, unknown>): void {
    this.actions.push(data ? { type: "LOG", event, data } : { type: "LOG", event });
  }

  reject(reason: string): void {
    this.rejected = reason;
    this.log("EVENT_REJECTED", { reason });
  }

  secs(n: number): number {
    return n * 1000;
  }
}

/** Estados de la conversación previa al despacho, en orden: solo se avanza. */
const PRE_ORDER: CaseStatus[] = ["NUEVO", "IDENTIFICANDO", "DIAGNOSTICANDO"];

const NEVER_INTERMEDIATE: ReadonlySet<CaseStatus> = new Set(["ESCALADO", "CANCELADO"]);

export function statusPath(from: CaseStatus, to: CaseStatus): CaseStatus[] {
  if (from === to) return [];
  const prev = new Map<CaseStatus, CaseStatus>();
  const queue: CaseStatus[] = [from];
  const seen = new Set<CaseStatus>([from]);
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const next of CASE_TRANSITIONS[cur]) {
      if (seen.has(next)) continue;
      seen.add(next);
      prev.set(next, cur);
      if (next === to) {
        const path: CaseStatus[] = [to];
        let p = cur;
        while (p !== from) {
          path.unshift(p);
          p = prev.get(p)!;
        }
        return path;
      }
      if (!NEVER_INTERMEDIATE.has(next)) queue.push(next);
    }
  }
  throw new Error(`Sin camino de estado ${from} → ${to}`);
}

// ---------------------------------------------------------------------------------------------
// Opciones que se ofrecen al coordinador.
// ---------------------------------------------------------------------------------------------

const label = (text: string): string => (text.length <= 24 ? text : `${text.slice(0, 23)}…`);

export const OPTION = {
  manual: { id: "MAN", kind: "MANUAL", label: "Lo gestiono yo" },
  cont: { id: "CONT", kind: "CONTINUE", label: "Continuar" },
  cancel: { id: "CLOSE", kind: "CLOSE", label: "Cancelar caso" },
  closeDone: { id: "CLOSE", kind: "CLOSE", label: "Cerrar caso" },
  wait: { id: "WAIT", kind: "WAIT", label: "Esperar recurso" },
  reassign: { id: "REAS", kind: "REASSIGN", label: "Reasignar" },
  working: { id: "WORK", kind: "STILL_WORKING", label: "Sigo gestionando" },
} as const satisfies Record<string, EscalationOption>;

function workshopOption(w: WorkshopCandidate, tariff: TariffLike): EscalationOption {
  return {
    id: `W:${w.workshopId}`,
    kind: "DISPATCH_WORKSHOP",
    label: label(`Carro taller ${w.name}`),
    ref: w.workshopId,
    costCop: tariff.tariffCop,
    ...(w.etaSeconds !== undefined ? { etaSeconds: w.etaSeconds } : {}),
  };
}

function allyOption(a: AllyCandidate): EscalationOption {
  return {
    id: `A:${a.allyId}`,
    kind: "DISPATCH_ALLY",
    label: label(a.name),
    ref: a.allyId,
    costCop: a.tariff.tariffCop,
    etaSeconds: a.etaSeconds,
  };
}

// ---------------------------------------------------------------------------------------------
// Escalamientos.
// ---------------------------------------------------------------------------------------------

function emitEscalation(r: Run, actions: EscalationAction[]): void {
  for (const a of actions) {
    if (a.type === "NOTIFY_STAFF") {
      r.phone(
        a.target.phone,
        { kind: "STAFF_ESCALATION", escalation: a.escalation, reminder: a.reminder },
        a.target.name,
      );
    } else if (a.type === "CALL_STAFF") {
      r.actions.push({ type: "CALL", to: a.target.phone, purpose: "STAFF_ESCALATION" });
    } else {
      r.actions.push({ type: "ALERT", code: "NO_STAFF_AVAILABLE" });
    }
  }
}

function openEscalation(
  r: Run,
  p: {
    kind: EscalationKind;
    reason: EscalationReason;
    detail?: string;
    options: EscalationOption[];
    recommendedOptionId?: string;
    resumePhase: WorkflowPhase;
  },
): void {
  const s = r.s;
  s.escalationCount += 1;
  const id = `${s.caseId}-E${s.escalationCount}`;
  const step = startEscalation(
    {
      id,
      kind: p.kind,
      reason: p.reason,
      options: p.options,
      ...(p.detail !== undefined ? { detail: p.detail } : {}),
      ...(p.recommendedOptionId !== undefined ? { recommendedOptionId: p.recommendedOptionId } : {}),
    },
    s.staff,
    r.now,
  );
  s.escalation = step.state;
  s.phase = "AWAITING_DECISION";
  s.resumePhase = p.resumePhase;
  s.humanInvolved = true;
  r.status(p.kind === "APPROVAL" ? "APROBACION_PENDIENTE" : "ESCALADO");
  r.log("ESCALATION_OPENED", { id, kind: p.kind, reason: p.reason });
  emitEscalation(r, step.actions);
}

/** Aviso no bloqueante a toda la cadena (accidente durante el despacho, conductor que pide humano…). */
function alertStaff(r: Run, reason: EscalationReason, detail?: string): void {
  r.s.humanInvolved = true;
  if (r.s.staff.length === 0) r.actions.push({ type: "ALERT", code: "NO_STAFF_AVAILABLE" });
  for (const st of r.s.staff) {
    r.phone(
      st.phone,
      detail ? { kind: "STAFF_ALERT", reason, detail } : { kind: "STAFF_ALERT", reason },
      st.name,
    );
  }
  r.log("STAFF_ALERT", { reason });
}

function clearEscalation(r: Run, why: string): void {
  if (!r.s.escalation) return;
  r.log("ESCALATION_CLOSED", { id: r.s.escalation.id, why });
  delete r.s.escalation;
  delete r.s.resumePhase;
  delete r.s.pending;
}

// ---------------------------------------------------------------------------------------------
// Búsqueda de carros talleres (sección 3.5).
// ---------------------------------------------------------------------------------------------

function startWorkshopSearch(r: Run): void {
  const s = r.s;
  s.phase = "WORKSHOP_SEARCH";
  s.workshopSearch = { startedAt: r.now, callRounds: 0, closed: false };
  r.status("BUSCANDO_CARRO_TALLER");
  for (const w of s.workshops) r.phone(w.phone, { kind: "WORKSHOP_AVAILABILITY_QUERY" }, w.name);
  r.log("WORKSHOP_SEARCH_STARTED", { workshops: s.workshops.length });
}

/** Cierra la búsqueda: los que no respondieron reciben "ya no se necesita". */
function closeWorkshopSearch(r: Run): void {
  const ws = r.s.workshopSearch;
  if (!ws || ws.closed) return;
  ws.closed = true;
  for (const w of r.s.workshops) {
    if (w.status === "PENDING") {
      w.status = "RELEASED";
      r.phone(w.phone, { kind: "WORKSHOP_NOT_NEEDED" }, w.name);
    }
  }
}

/** Libera a los carros talleres que confirmaron pero no fueron asignados. */
function releaseWorkshops(r: Run, exceptId?: string): void {
  for (const w of r.s.workshops) {
    if (w.workshopId === exceptId) continue;
    if (w.status === "PENDING" || w.status === "CONFIRMED") {
      w.status = "RELEASED";
      r.phone(w.phone, { kind: "WORKSHOP_NOT_NEEDED" }, w.name);
    }
  }
}

function byEta(a: WorkshopCandidate, b: WorkshopCandidate): number {
  // Sin ETA va al final; a igual ETA, el que confirmó primero (repliedAt siempre existe si confirmó).
  const ea = a.etaSeconds ?? Infinity;
  const eb = b.etaSeconds ?? Infinity;
  return ea !== eb ? ea - eb : a.repliedAt! - b.repliedAt!;
}

function selectWorkshop(r: Run): void {
  const s = r.s;
  const confirmed = s.workshops.filter((w) => w.status === "CONFIRMED").sort(byEta);
  closeWorkshopSearch(r);
  const best = confirmed[0];
  if (!best) {
    startAllySearch(r, "WORKSHOPS_WITHDREW");
    return;
  }
  r.log("WORKSHOP_SELECTED", { workshopId: best.workshopId, confirmed: confirmed.length });
  const alternatives = [
    ...confirmed.slice(1).map((w) => workshopOption(w, s.workshopTariff!)),
    ...s.allies.slice(0, 2).map(allyOption),
  ];
  proposeCandidate(
    r,
    { type: "WORKSHOP", id: best.workshopId, name: best.name, phone: best.phone },
    s.workshopTariff!,
    best.etaSeconds,
    alternatives,
  );
}

function maybeSelectEarly(r: Run): void {
  const ws = r.s.workshops;
  const allReplied = ws.every((w) => w.status !== "PENDING");
  const confirmed = ws.filter((w) => w.status === "CONFIRMED");
  if (!allReplied) return;
  if (confirmed.length === 0) {
    r.log("ALL_WORKSHOPS_DECLINED");
    closeWorkshopSearch(r);
    startAllySearch(r, "ALL_WORKSHOPS_DECLINED");
  } else if (confirmed.every((w) => w.etaSeconds !== undefined)) {
    selectWorkshop(r);
  }
}

function workshopReminder(r: Run): void {
  const s = r.s;
  const ws = s.workshopSearch!;
  ws.reminderAt = r.now;
  for (const w of s.workshops.filter((x) => x.status === "PENDING")) {
    r.phone(w.phone, { kind: "RESOURCE_REMINDER" }, w.name);
  }
  r.log("WORKSHOP_REMINDER");
  if (r.cfg.voice.enabled && r.cfg.workshopSearch.maxCallAttempts > 0) workshopCallRound(r);
  else directorLocate(r);
}

function workshopCallRound(r: Run): void {
  const ws = r.s.workshopSearch!;
  ws.callRounds += 1;
  ws.lastCallAt = r.now;
  for (const w of r.s.workshops.filter((x) => x.status === "PENDING")) {
    r.actions.push({ type: "CALL", to: w.phone, purpose: "WORKSHOP_INSIST" });
  }
}

/** Se le pide al director ubicar los carros talleres (sección 3.5). */
function directorLocate(r: Run): void {
  const s = r.s;
  const ws = s.workshopSearch!;
  ws.directorAt = r.now;
  const minutesWaited = Math.round((r.now - ws.startedAt) / 60_000);
  const allyAtMinute = Math.round(r.cfg.workshopSearch.allyFallbackAfterSeconds / 60);
  const directors = s.staff.filter((x) => x.role === "DIRECTOR");
  const targets = directors.length > 0 ? directors : s.staff.slice(0, 1);
  for (const d of targets) {
    r.phone(d.phone, { kind: "DIRECTOR_LOCATE_WORKSHOPS", minutesWaited, allyAtMinute }, d.name);
    if (r.cfg.voice.enabled) r.actions.push({ type: "CALL", to: d.phone, purpose: "DIRECTOR_LOCATE" });
  }
  if (targets.length === 0) r.actions.push({ type: "ALERT", code: "NO_STAFF_AVAILABLE" });
  r.log("DIRECTOR_LOCATE_WORKSHOPS", { minutesWaited });
}

// ---------------------------------------------------------------------------------------------
// Aliados.
// ---------------------------------------------------------------------------------------------

function excludedAllyIds(s: WorkflowState): Set<string> {
  const ids = new Set(s.allyAttempts.map((a) => a.allyId));
  for (const a of s.assignmentHistory) if (a.resource.type === "ALLY") ids.add(a.resource.id);
  return ids;
}

function remainingAllies(s: WorkflowState): AllyCandidate[] {
  const excluded = excludedAllyIds(s);
  return s.allies.filter((a) => !excluded.has(a.allyId));
}

function startAllySearch(r: Run, why: string): void {
  r.s.phase = "ALLY_SEARCH";
  r.status("BUSCANDO_ALIADO");
  r.log("ALLY_SEARCH_STARTED", { why });
  offerNextAlly(r);
}

function offerNextAlly(r: Run): void {
  const s = r.s;
  const remaining = remainingAllies(s);
  if (remaining.length === 0) {
    openEscalation(r, {
      kind: "DECISION",
      reason: s.allies.length === 0 ? "NO_WORKSHOP_OR_ALLY" : "ALLIES_EXHAUSTED",
      options: [OPTION.manual, OPTION.cancel],
      recommendedOptionId: OPTION.manual.id,
      resumePhase: "ALLY_SEARCH",
    });
    r.driver({ kind: "DRIVER_UPDATE", stage: "ESCALATED" });
    return;
  }
  if (s.allyStrikes >= r.cfg.allySearch.maxAttemptsBeforeEscalation) {
    const options = [...remaining.slice(0, 3).map(allyOption), OPTION.manual];
    openEscalation(r, {
      kind: "DECISION",
      reason: "ALLIES_EXHAUSTED",
      detail: `${s.allyStrikes} aliados sin aceptar`,
      options,
      recommendedOptionId: options[0]!.id,
      resumePhase: "ALLY_SEARCH",
    });
    r.driver({ kind: "DRIVER_UPDATE", stage: "ESCALATED" });
    return;
  }
  const next = remaining[0]!;
  proposeCandidate(
    r,
    { type: "ALLY", id: next.allyId, name: next.name, phone: next.phone },
    next.tariff,
    next.etaSeconds,
    remaining.slice(1, 3).map(allyOption),
  );
}

function offerAlly(r: Run, ally: AllyCandidate, approvedBy?: string): void {
  const s = r.s;
  clearEscalation(r, "ALLY_OFFERED");
  s.phase = "ALLY_SEARCH";
  r.status("BUSCANDO_ALIADO");
  s.allyAttempts.push({ allyId: ally.allyId, offeredAt: r.now, ...(approvedBy ? { approvedBy } : {}) });
  r.phone(ally.phone, { kind: "ALLY_ORDER", tariffCop: ally.tariff.tariffCop }, ally.name);
  r.log("ALLY_OFFERED", { allyId: ally.allyId, attempt: s.allyAttempts.length });
}

function currentAttempt(s: WorkflowState) {
  const last = s.allyAttempts[s.allyAttempts.length - 1];
  return last && !last.outcome ? last : undefined;
}

function withdrawAllyOffer(r: Run): void {
  const attempt = currentAttempt(r.s);
  if (!attempt) return;
  attempt.outcome = "WITHDRAWN";
  attempt.decidedAt = r.now;
  const ally = r.s.allies.find((a) => a.allyId === attempt.allyId)!;
  r.phone(ally.phone, { kind: "ORDER_EXPIRED" }, ally.name);
}

// ---------------------------------------------------------------------------------------------
// Propuesta, aprobación y asignación.
// ---------------------------------------------------------------------------------------------

function proposeCandidate(
  r: Run,
  resource: ResourceRef,
  tariff: TariffLike,
  etaSeconds: number | undefined,
  alternatives: EscalationOption[],
): void {
  const s = r.s;
  const approval = requiresApproval({ tariff, isTireChange: s.isTireChange }, r.cfg);
  if (!approval.required) {
    commit(r, resource, tariff, etaSeconds);
    return;
  }
  const own: EscalationOption =
    resource.type === "WORKSHOP"
      ? workshopOption(
          s.workshops.find((w) => w.workshopId === resource.id)!,
          tariff,
        )
      : allyOption(s.allies.find((a) => a.allyId === resource.id)!);
  const options = [own, ...alternatives.slice(0, 2), OPTION.manual];
  const resumePhase = s.phase;
  openEscalation(r, {
    kind: "APPROVAL",
    reason: "APPROVAL_REQUIRED",
    detail: [...approval.reasons, ...approval.adjustments].join(", "),
    options,
    recommendedOptionId: own.id,
    resumePhase,
  });
  s.pending = {
    resource,
    tariffCop: tariff.tariffCop,
    ...(etaSeconds !== undefined ? { etaSeconds } : {}),
    approvalReasons: approval.reasons,
  };
}

function commit(
  r: Run,
  resource: ResourceRef,
  tariff: TariffLike,
  etaSeconds?: number,
  approvedBy?: string,
): void {
  if (resource.type === "WORKSHOP") {
    assign(r, resource, tariff.tariffCop, etaSeconds, approvedBy);
  } else {
    offerAlly(
      r,
      r.s.allies.find((a) => a.allyId === resource.id)!,
      approvedBy,
    );
  }
}

function assign(
  r: Run,
  resource: ResourceRef,
  tariffCop: number,
  etaSeconds?: number,
  approvedBy?: string,
): void {
  const s = r.s;
  clearEscalation(r, "ASSIGNED");
  const eta = etaSeconds ?? r.cfg.followUp.unknownEtaSeconds;
  s.assignment = {
    resource,
    tariffCop,
    assignedAt: r.now,
    expectedArrivalAt: r.now + r.secs(eta),
    ...(etaSeconds !== undefined ? { etaSeconds } : {}),
    ...(approvedBy ? { approvedBy } : {}),
  };
  s.phase = "EN_ROUTE";
  r.status("ASIGNADO");
  r.status("EN_CAMINO");
  closeWorkshopSearch(r);
  releaseWorkshops(r, resource.type === "WORKSHOP" ? resource.id : undefined);
  if (resource.type === "WORKSHOP") {
    r.phone(resource.phone, { kind: "WORKSHOP_ORDER", tariffCop }, resource.name);
  }
  r.driver({
    kind: "DRIVER_ASSIGNED",
    resourceType: resource.type,
    resourceName: resource.name,
    resourcePhone: resource.phone,
    etaMinutes: etaSeconds !== undefined ? Math.ceil(etaSeconds / 60) : null,
  });
  r.log("ASSIGNED", { type: resource.type, id: resource.id, approvedBy: approvedBy ?? null });
}

function reassign(r: Run, notifyResource: boolean): void {
  const s = r.s;
  const a = s.assignment!;
  if (notifyResource) r.phone(a.resource.phone, { kind: "RESOURCE_CASE_CANCELLED" }, a.resource.name);
  s.assignmentHistory.push(a);
  delete s.assignment;
  delete s.onSiteAt;
  s.reassignments += 1;
  s.allyStrikes = 0;
  clearEscalation(r, "REASSIGN");
  r.driver({ kind: "DRIVER_REASSIGNING" });
  startAllySearch(r, "REASSIGN");
}

// ---------------------------------------------------------------------------------------------
// Seguimiento y cierre (sección 3.6).
// ---------------------------------------------------------------------------------------------

function markOnSite(r: Run, notifyDriver: boolean): void {
  const s = r.s;
  clearEscalation(r, "RESOURCE_ON_SITE");
  s.phase = "ON_SITE";
  s.onSiteAt = r.now;
  s.photoReminders = 0;
  delete s.lastPhotoReminderAt;
  r.status("EN_SITIO");
  if (notifyDriver) r.driver({ kind: "DRIVER_RESOURCE_ARRIVED" });
  r.log("RESOURCE_ON_SITE");
}

function requestConfirmation(r: Run, photoMissing: boolean): void {
  const s = r.s;
  s.phase = "AWAITING_CONFIRMATION";
  s.finalPhotoMissing = photoMissing;
  s.confirmationRequestedAt = r.now;
  s.closeReminders = 0;
  r.status("TERMINADO_SIN_CONFIRMAR");
  r.driver({ kind: "DRIVER_CONFIRM_ROLLING", reminder: false });
}

function closeByDriver(r: Run): void {
  const s = r.s;
  clearEscalation(r, "DRIVER_CONFIRMED");
  s.closedAt = r.now;
  s.closedBy = "DRIVER";
  r.status("CERRADO");
  const res = s.assignment!.resource;
  r.phone(res.phone, { kind: "RESOURCE_CASE_CLOSED" }, res.name);
  s.phase = "AWAITING_RATING";
  r.driver({ kind: "DRIVER_RATING_REQUEST" });
  r.log("CASE_CLOSED", { by: "DRIVER" });
}

function closeByStaff(r: Run, staff: StaffTarget): void {
  const s = r.s;
  clearEscalation(r, "STAFF_CLOSED");
  s.closedAt = r.now;
  s.closedBy = "STAFF";
  r.status("CERRADO");
  if (s.assignment)
    r.phone(s.assignment.resource.phone, { kind: "RESOURCE_CASE_CLOSED" }, s.assignment.resource.name);
  r.driver({ kind: "DRIVER_CLOSED" });
  r.log("CASE_CLOSED", { by: "STAFF", staffId: staff.staffId });
  finish(r);
}

function cancelCase(r: Run, why: string): void {
  const s = r.s;
  clearEscalation(r, "CANCELLED");
  withdrawAllyOffer(r);
  closeWorkshopSearch(r);
  releaseWorkshops(r);
  if (s.assignment)
    r.phone(s.assignment.resource.phone, { kind: "RESOURCE_CASE_CANCELLED" }, s.assignment.resource.name);
  s.closedAt = r.now;
  r.status("CANCELADO");
  r.log("CASE_CANCELLED", { why });
  finish(r);
}

/** Sin fotos no se despacha (decisión de Lorry): se cierra y los coordinadores reciben el reporte. */
function closeWithoutEvidence(r: Run): void {
  const s = r.s;
  delete s.evidenceWait;
  clearEscalation(r, "CANCELLED");
  s.closeReason = "NO_EVIDENCE";
  s.closedAt = r.now;
  r.driver({ kind: "DRIVER_CLOSED_NO_EVIDENCE" });
  r.status("CANCELADO");
  r.log("CASE_CLOSED_NO_EVIDENCE");
  finish(r);
}

function finish(r: Run): void {
  r.s.phase = "DONE";
  delete r.s.escalation;
  r.actions.push({ type: "CLOSE_SUMMARY" });
}

function goHumanOwned(r: Run, staff: StaffTarget): void {
  const s = r.s;
  clearEscalation(r, "MANUAL");
  withdrawAllyOffer(r);
  closeWorkshopSearch(r);
  if (!s.assignment) releaseWorkshops(r);
  s.phase = "HUMAN_OWNED";
  s.humanOwner = staff;
  s.humanOwnedSince = r.now;
  s.humanCheckAt = r.now + r.secs(r.cfg.escalation.humanOwnedCheckSeconds);
  s.humanInvolved = true;
  s.escalationCount += 1;
  s.escalation = {
    id: `${s.caseId}-E${s.escalationCount}`,
    kind: "DECISION",
    reason: "OTHER",
    detail: "HUMAN_OWNED",
    options: [OPTION.working, OPTION.closeDone],
    chain: s.staff,
    index: 0,
    step: "NOTIFIED",
    stepAt: r.now,
    startedAt: r.now,
    cycle: 0,
  };
  r.status("ESCALADO");
  r.driver({ kind: "DRIVER_HUMAN_HANDLING", staffName: staff.name });
  r.log("HUMAN_OWNED", { staffId: staff.staffId });
}

// ---------------------------------------------------------------------------------------------
// Temporizadores.
// ---------------------------------------------------------------------------------------------

interface TimerItem {
  key: string;
  at: number;
  fire: (r: Run) => void;
}

function needsDriverUpdates(s: WorkflowState): boolean {
  if (s.phase === "WORKSHOP_SEARCH" || s.phase === "ALLY_SEARCH") return true;
  return s.phase === "AWAITING_DECISION" && !s.assignment;
}

function timers(s: WorkflowState, cfg: OperationalConfig): TimerItem[] {
  const sec = (n: number) => n * 1000;
  const items: TimerItem[] = [];

  if (needsDriverUpdates(s)) {
    const stage =
      s.phase !== "AWAITING_DECISION"
        ? "SEARCHING"
        : s.escalation?.kind === "APPROVAL"
          ? "APPROVAL"
          : "ESCALATED";
    items.push({
      key: "DRIVER_UPDATE",
      at: s.lastDriverUpdateAt + sec(cfg.escalation.driverUpdateIntervalSeconds),
      fire: (r) => r.driver({ kind: "DRIVER_UPDATE", stage }),
    });
  }

  switch (s.phase) {
    case "PRE_DISPATCH": {
      const ev = s.evidenceWait;
      if (ev && !ev.reminded) {
        items.push({
          key: "EVIDENCE_REMINDER",
          at: ev.since + sec(cfg.photos.driverReminderSeconds),
          fire: (r) => {
            r.s.evidenceWait!.reminded = true;
            const left = cfg.photos.closeWithoutEvidenceSeconds - cfg.photos.driverReminderSeconds;
            r.driver({ kind: "DRIVER_EVIDENCE_REMINDER", closeInMinutes: Math.max(1, Math.ceil(left / 60)) });
            r.log("EVIDENCE_REMINDER");
          },
        });
      }
      if (ev) {
        items.push({
          key: "CLOSE_NO_EVIDENCE",
          at: ev.since + sec(cfg.photos.closeWithoutEvidenceSeconds),
          fire: closeWithoutEvidence,
        });
      }
      items.push({
        key: "STALLED",
        at: s.lastActivityAt + sec(cfg.monitoring.stuckCaseAfterSeconds),
        fire: (r) =>
          openEscalation(r, {
            kind: "DECISION",
            reason: "OTHER",
            detail: "Conversación sin avance",
            options: [OPTION.cont, OPTION.manual, OPTION.cancel],
            resumePhase: "PRE_DISPATCH",
          }),
      });
      break;
    }
    case "WORKSHOP_SEARCH": {
      const ws = s.workshopSearch!;
      const wcfg = cfg.workshopSearch;
      if (ws.firstConfirmationAt !== undefined) {
        items.push({
          key: "SELECT",
          at: ws.firstConfirmationAt + sec(wcfg.multiConfirmWindowSeconds),
          fire: selectWorkshop,
        });
      } else {
        if (ws.reminderAt === undefined) {
          items.push({
            key: "REMINDER",
            at: ws.startedAt + sec(wcfg.responseWindowSeconds),
            fire: workshopReminder,
          });
        } else if (ws.directorAt === undefined) {
          const at = ws.lastCallAt! + sec(wcfg.callIntervalSeconds);
          items.push({
            key: "CALLS",
            at,
            fire: (r) => (ws.callRounds < wcfg.maxCallAttempts ? workshopCallRound(r) : directorLocate(r)),
          });
        }
        items.push({
          key: "ALLY_FALLBACK",
          at: ws.startedAt + sec(wcfg.allyFallbackAfterSeconds),
          fire: (r) => {
            closeWorkshopSearch(r);
            startAllySearch(r, "NO_WORKSHOP_CONFIRMED");
          },
        });
      }
      break;
    }
    case "ALLY_SEARCH": {
      const attempt = currentAttempt(s)!;
      items.push({
        key: "ALLY_TIMEOUT",
        at: attempt.offeredAt + sec(cfg.allySearch.confirmTimeoutSeconds),
        fire: (r) => {
          const a = currentAttempt(r.s)!;
          a.outcome = "TIMEOUT";
          a.decidedAt = r.now;
          r.s.allyStrikes += 1;
          const ally = r.s.allies.find((x) => x.allyId === a.allyId)!;
          r.phone(ally.phone, { kind: "ORDER_EXPIRED" }, ally.name);
          r.log("ALLY_TIMEOUT", { allyId: a.allyId });
          offerNextAlly(r);
        },
      });
      break;
    }
    case "AWAITING_DECISION": {
      items.push({
        key: "ESCALATION",
        at: escalationWakeAt(s.escalation!, cfg),
        fire: (r) => {
          const step = advanceEscalation(r.s.escalation!, r.now, r.cfg);
          r.s.escalation = step.state;
          emitEscalation(r, step.actions);
        },
      });
      break;
    }
    case "HUMAN_OWNED": {
      items.push({
        key: "HUMAN_CHECK",
        at: s.humanCheckAt!,
        fire: (r) => {
          const owner = r.s.humanOwner!;
          r.s.humanCheckAt = r.now + r.secs(r.cfg.escalation.humanOwnedCheckSeconds);
          r.s.escalation = { ...r.s.escalation!, stepAt: r.now, cycle: r.s.escalation!.cycle + 1 };
          r.phone(
            owner.phone,
            { kind: "STAFF_ESCALATION", escalation: r.s.escalation, reminder: true },
            owner.name,
          );
        },
      });
      break;
    }
    case "EN_ROUTE": {
      const a = s.assignment!;
      if (a.lateNotifiedAt === undefined) {
        items.push({
          key: "LATE_CHECK",
          at: a.expectedArrivalAt + sec(cfg.followUp.lateArrivalGraceSeconds),
          fire: (r) => {
            r.s.assignment!.lateNotifiedAt = r.now;
            r.phone(a.resource.phone, { kind: "RESOURCE_STATUS_QUERY" }, a.resource.name);
            r.driver({ kind: "DRIVER_DELAY" });
            r.log("LATE_ARRIVAL");
          },
        });
      } else {
        items.push({
          key: "LATE_ESCALATE",
          at: a.lateNotifiedAt + sec(cfg.followUp.lateArrivalEscalateAfterSeconds),
          fire: (r) =>
            openEscalation(r, {
              kind: "DECISION",
              reason: "LATE_ARRIVAL",
              options: [OPTION.wait, OPTION.reassign, OPTION.manual],
              resumePhase: "EN_ROUTE",
            }),
        });
      }
      break;
    }
    case "ON_SITE": {
      items.push({
        key: "FINAL_PHOTO",
        at: (s.lastPhotoReminderAt ?? s.onSiteAt!) + sec(cfg.followUp.finalPhotoReminderSeconds),
        fire: (r) => {
          if (r.s.photoReminders < 1) {
            r.s.photoReminders += 1;
            r.s.lastPhotoReminderAt = r.now;
            const res = r.s.assignment!.resource;
            r.phone(res.phone, { kind: "RESOURCE_FINAL_PHOTO_REMINDER" }, res.name);
          } else {
            requestConfirmation(r, true);
          }
        },
      });
      break;
    }
    case "AWAITING_CONFIRMATION": {
      items.push({
        key: "CLOSE_REMINDER",
        at:
          s.confirmationRequestedAt! +
          sec(cfg.followUp.closeConfirmationReminderSeconds) * (s.closeReminders + 1),
        fire: (r) => {
          if (r.s.closeReminders < r.cfg.followUp.maxCloseReminders) {
            r.s.closeReminders += 1;
            r.driver({ kind: "DRIVER_CONFIRM_ROLLING", reminder: true });
          } else {
            openEscalation(r, {
              kind: "DECISION",
              reason: "NO_CLOSE_CONFIRMATION",
              options: [OPTION.closeDone, OPTION.manual],
              recommendedOptionId: OPTION.closeDone.id,
              resumePhase: "AWAITING_CONFIRMATION",
            });
          }
        },
      });
      break;
    }
    case "AWAITING_RATING": {
      items.push({
        key: "RATING_TIMEOUT",
        at: s.closedAt! + sec(cfg.followUp.ratingWaitSeconds),
        fire: finish,
      });
      break;
    }
    case "DONE":
      break;
  }
  return items;
}

export function computeWakeAt(state: WorkflowState, config: OperationalConfig): number | null {
  const items = timers(state, config);
  return items.length === 0 ? null : Math.min(...items.map((i) => i.at));
}

function tick(r: Run): void {
  for (let guard = 0; guard < 100; guard++) {
    const due = timers(r.s, r.cfg)
      .filter((i) => i.at <= r.now)
      .sort((a, b) => a.at - b.at);
    const first = due[0];
    if (!first) return;
    r.log("TIMER_FIRED", { key: first.key });
    first.fire(r);
  }
  /* v8 ignore next */
  throw new Error("Temporizadores en bucle: un disparo no cambió el estado");
}

// ---------------------------------------------------------------------------------------------
// Eventos.
// ---------------------------------------------------------------------------------------------

function onOpenEscalation(r: Run, e: Extract<WorkflowEvent, { type: "OPEN_ESCALATION" }>): void {
  const s = r.s;
  if (e.staff) s.staff = e.staff;
  if (s.phase === "DONE" || s.phase === "AWAITING_RATING") return r.reject("CASE_CLOSED");
  if (s.phase === "PRE_DISPATCH") {
    const transfer = e.kind === "TRANSFER";
    openEscalation(r, {
      kind: e.kind,
      reason: e.reason,
      ...(e.detail !== undefined ? { detail: e.detail } : {}),
      options: transfer
        ? [OPTION.manual, OPTION.cont, OPTION.cancel]
        : [OPTION.cont, OPTION.manual, OPTION.cancel],
      ...(transfer ? { recommendedOptionId: OPTION.manual.id } : {}),
      resumePhase: "PRE_DISPATCH",
    });
    return;
  }
  // Con el despacho en marcha no se detiene nada: se avisa a toda la cadena.
  if (e.kind === "URGENT") s.urgentAlerts += 1;
  alertStaff(r, e.reason, e.detail);
}

function onStartDispatch(r: Run, e: Extract<WorkflowEvent, { type: "START_DISPATCH" }>): void {
  const s = r.s;
  if (s.phase !== "PRE_DISPATCH") return r.reject("NOT_IN_PRE_DISPATCH");
  if (e.staff) s.staff = e.staff;
  s.serviceCode = e.serviceCode;
  s.isTireChange = e.isTireChange;
  s.dispatchWithoutPhotos = e.dispatchWithoutPhotos;
  s.dispatchStartedAt = r.now;
  s.workshopTariff = e.workshopTariff;
  s.workshops = e.workshops.map((w) => ({ ...w, status: "PENDING" }));
  s.allies = e.allies;
  s.lastDriverUpdateAt = r.now;
  delete s.evidenceWait;
  r.log("DISPATCH_STARTED", { serviceCode: e.serviceCode, withoutPhotos: e.dispatchWithoutPhotos });
  if (s.workshops.length > 0 && s.workshopTariff) startWorkshopSearch(r);
  else startAllySearch(r, s.workshops.length === 0 ? "NO_ACTIVE_WORKSHOPS" : "SERVICE_NOT_BY_WORKSHOPS");
}

function onWorkshopReply(r: Run, e: Extract<WorkflowEvent, { type: "WORKSHOP_REPLY" }>): void {
  const s = r.s;
  const w = s.workshops.find((x) => x.phone === e.phone);
  if (!w) return r.reject("UNKNOWN_SENDER");
  if (s.assignment?.resource.id === w.workshopId) return r.reject("ALREADY_ASSIGNED");
  const ws = s.workshopSearch;
  if (s.phase !== "WORKSHOP_SEARCH" || !ws || ws.closed) {
    if (e.available && w.status !== "CONFIRMED") r.phone(w.phone, { kind: "WORKSHOP_NOT_NEEDED" }, w.name);
    return r.reject("LATE");
  }
  w.repliedAt = r.now;
  if (!e.available) {
    w.status = "DECLINED";
    r.log("WORKSHOP_DECLINED", { workshopId: w.workshopId });
  } else {
    const wasConfirmed = w.status === "CONFIRMED";
    w.status = "CONFIRMED";
    if (e.etaSeconds !== undefined) w.etaSeconds = e.etaSeconds;
    else if (!wasConfirmed) r.phone(w.phone, { kind: "WORKSHOP_LOCATION_REQUEST" }, w.name);
    if (ws.firstConfirmationAt === undefined) ws.firstConfirmationAt = r.now;
    r.log("WORKSHOP_CONFIRMED", { workshopId: w.workshopId, etaSeconds: w.etaSeconds ?? null });
  }
  maybeSelectEarly(r);
}

function onAllyReply(r: Run, e: Extract<WorkflowEvent, { type: "ALLY_REPLY" }>): void {
  const s = r.s;
  const ally = s.allies.find((a) => a.phone === e.phone);
  if (!ally) return r.reject("UNKNOWN_SENDER");
  if (s.assignment?.resource.id === ally.allyId) return r.reject("ALREADY_ASSIGNED");
  const attempt = currentAttempt(s);
  if (s.phase !== "ALLY_SEARCH" || !attempt || attempt.allyId !== ally.allyId) {
    if (e.accepted) r.phone(ally.phone, { kind: "ORDER_EXPIRED" }, ally.name);
    return r.reject("LATE");
  }
  attempt.decidedAt = r.now;
  if (e.accepted) {
    attempt.outcome = "ACCEPTED";
    assign(
      r,
      { type: "ALLY", id: ally.allyId, name: ally.name, phone: ally.phone },
      ally.tariff.tariffCop,
      ally.etaSeconds,
      attempt.approvedBy,
    );
  } else {
    attempt.outcome = "REJECTED";
    s.allyStrikes += 1;
    r.log("ALLY_REJECTED", { allyId: ally.allyId });
    offerNextAlly(r);
  }
}

function onStaffDecision(r: Run, e: Extract<WorkflowEvent, { type: "STAFF_DECISION" }>): void {
  const s = r.s;
  const esc = s.escalation;
  if (!esc || (s.phase !== "AWAITING_DECISION" && s.phase !== "HUMAN_OWNED")) {
    if (s.staff.some((x) => x.phone === e.phone)) r.phone(e.phone, { kind: "STAFF_ALREADY_RESOLVED" });
    return r.reject("NO_OPEN_ESCALATION");
  }
  const res = resolveEscalation(esc, e.phone, e.optionId);
  if (!res.ok) return r.reject(res.error);
  const { option, staff } = res;
  r.log("STAFF_DECISION", { escalationId: esc.id, option: option.id, staffId: staff.staffId });
  r.phone(staff.phone, { kind: "STAFF_DECISION_ACK", optionLabel: option.label }, staff.name);

  switch (option.kind) {
    case "DISPATCH_WORKSHOP": {
      const w = s.workshops.find((x) => x.workshopId === option.ref)!;
      assign(
        r,
        { type: "WORKSHOP", id: w.workshopId, name: w.name, phone: w.phone },
        s.workshopTariff!.tariffCop,
        w.etaSeconds,
        staff.name,
      );
      return;
    }
    case "DISPATCH_ALLY": {
      s.allyStrikes = 0;
      offerAlly(
        r,
        s.allies.find((a) => a.allyId === option.ref)!,
        staff.name,
      );
      return;
    }
    case "CONTINUE": {
      s.overrides[esc.reason] = true;
      clearEscalation(r, "CONTINUE");
      s.phase = "PRE_DISPATCH";
      s.lastActivityAt = r.now;
      r.status("DIAGNOSTICANDO");
      r.driver({ kind: "DRIVER_CONTINUE" });
      r.actions.push({ type: "REEVALUATE" });
      return;
    }
    case "MANUAL":
      goHumanOwned(r, staff);
      return;
    case "STILL_WORKING":
      s.humanCheckAt = r.now + r.secs(r.cfg.escalation.humanOwnedCheckSeconds);
      return;
    case "WAIT": {
      clearEscalation(r, "WAIT");
      const a = s.assignment!;
      a.expectedArrivalAt = r.now;
      delete a.lateNotifiedAt;
      s.phase = "EN_ROUTE";
      r.status("EN_CAMINO");
      return;
    }
    case "REASSIGN":
      reassign(r, true);
      return;
    case "CLOSE":
      if (s.assignment || s.phase === "HUMAN_OWNED") closeByStaff(r, staff);
      else {
        r.driver({ kind: "DRIVER_CANCELLED" });
        cancelCase(r, "STAFF_CLOSED");
      }
      return;
  }
}

function onResourceArrived(r: Run, e: { phone: string }, viaPhoto: boolean): boolean {
  const s = r.s;
  const a = s.assignment;
  if (!a || a.resource.phone !== e.phone) {
    r.reject("NOT_ASSIGNED_RESOURCE");
    return false;
  }
  const enRoute = s.phase === "EN_ROUTE" || (s.phase === "AWAITING_DECISION" && s.resumePhase === "EN_ROUTE");
  if (enRoute) {
    markOnSite(r, !viaPhoto);
    return true;
  }
  if (s.phase === "ON_SITE") return true;
  r.reject("UNEXPECTED_IN_PHASE");
  return false;
}

function onDriverConfirmation(r: Run, rolling: boolean): void {
  const s = r.s;
  const closable =
    s.phase === "AWAITING_CONFIRMATION" ||
    s.phase === "ON_SITE" ||
    (s.phase === "AWAITING_DECISION" && s.resumePhase === "AWAITING_CONFIRMATION") ||
    (s.phase === "HUMAN_OWNED" && !!s.assignment);
  if (!closable) return r.reject("UNEXPECTED_IN_PHASE");
  if (rolling) return closeByDriver(r);

  const res = s.assignment!.resource;
  r.driver({ kind: "DRIVER_NOT_ROLLING_ACK" });
  r.phone(res.phone, { kind: "RESOURCE_DRIVER_NOT_ROLLING" }, res.name);
  alertStaff(r, "DRIVER_REPORTS_NOT_ROLLING");
  if (s.phase === "HUMAN_OWNED") return;
  delete s.finalPhotoAt;
  markOnSite(r, false);
}

export function decide(state: WorkflowState, event: WorkflowEvent, ctx: WorkflowContext): WorkflowResult {
  const r = new Run(state, ctx.config, ctx.now);
  if (r.s.phase !== "DONE") tick(r);
  const s = r.s;

  if (s.phase === "DONE" && event.type !== "TIMER") {
    r.reject("CASE_DONE");
  } else {
    switch (event.type) {
      case "TIMER":
        break;
      case "CONVERSATION_PROGRESS":
        s.lastActivityAt = r.now;
        s.lastDriverUpdateAt = r.now;
        if (
          event.status &&
          s.phase === "PRE_DISPATCH" &&
          PRE_ORDER.indexOf(s.status) < PRE_ORDER.indexOf(event.status)
        ) {
          r.status(event.status);
        }
        break;
      case "AWAITING_EVIDENCE":
        if (s.phase === "PRE_DISPATCH" && !s.evidenceWait) {
          s.evidenceWait = { since: event.since, reminded: false };
          r.log("EVIDENCE_WAIT_STARTED");
        }
        break;
      case "EVIDENCE_RECEIVED":
        if (s.evidenceWait) {
          delete s.evidenceWait;
          r.log("EVIDENCE_RECEIVED");
        }
        break;
      case "OPEN_ESCALATION":
        onOpenEscalation(r, event);
        break;
      case "START_DISPATCH":
        onStartDispatch(r, event);
        break;
      case "WORKSHOP_REPLY":
        onWorkshopReply(r, event);
        break;
      case "WORKSHOP_ORDER_REPLY": {
        const a = s.assignment;
        if (!a || a.resource.type !== "WORKSHOP" || a.resource.phone !== event.phone) {
          r.reject("NOT_ASSIGNED_RESOURCE");
        } else if (event.accepted) {
          r.log("WORKSHOP_ORDER_ACK");
        } else if (
          s.phase === "EN_ROUTE" ||
          (s.phase === "AWAITING_DECISION" && s.resumePhase === "EN_ROUTE")
        ) {
          r.log("WORKSHOP_ORDER_DECLINED", { workshopId: a.resource.id });
          reassign(r, false);
        } else {
          r.reject("UNEXPECTED_IN_PHASE");
        }
        break;
      }
      case "ALLY_REPLY":
        onAllyReply(r, event);
        break;
      case "STAFF_DECISION":
        onStaffDecision(r, event);
        break;
      case "RESOURCE_ARRIVED":
        onResourceArrived(r, event, false);
        break;
      case "FINAL_PHOTO":
        if (onResourceArrived(r, event, true)) {
          s.finalPhotoAt = r.now;
          requestConfirmation(r, false);
        }
        break;
      case "DRIVER_CONFIRMATION":
        onDriverConfirmation(r, event.rolling);
        break;
      case "DRIVER_RATING":
        if (s.phase !== "AWAITING_RATING") r.reject("UNEXPECTED_IN_PHASE");
        else if (!Number.isInteger(event.rating) || event.rating < 1 || event.rating > 5)
          r.reject("INVALID_RATING");
        else {
          s.rating = event.rating;
          finish(r);
        }
        break;
      case "CANCEL":
        if (s.phase === "AWAITING_RATING") r.reject("ALREADY_CLOSED");
        else cancelCase(r, event.reason);
        break;
    }
  }
  // Un evento puede dejar temporizadores vencidos (ej. cambio de fase): se disparan ya.
  if (r.s.phase !== "DONE") tick(r);

  return {
    state: r.s,
    actions: r.actions,
    wakeAt: computeWakeAt(r.s, r.cfg),
    ...(r.rejected ? { rejected: r.rejected } : {}),
  };
}
