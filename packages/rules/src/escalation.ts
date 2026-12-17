import type { OperationalConfig, Staff } from "@lorry/domain";
import type { EscalationReason } from "./triage.js";

/**
 * Escalamiento a coordinadores (sección 3.7) como reductor puro.
 *
 * Cadena: coordinadores activos por prioridad y luego el director. A cada uno se le escribe por
 * WhatsApp; si no responde en `coordinatorResponseSeconds` se le llama (si la voz está habilitada) y,
 * tras `afterCallWaitSeconds`, se pasa al siguiente. Al terminar la cadena vuelve a empezar: un caso
 * escalado nunca queda sin una acción programada.
 *
 * Urgente (accidente, riesgo): se notifica a toda la cadena a la vez y luego sigue el ciclo normal.
 * Cualquier coordinador o el director puede responder, no solo el que está "de turno" en la cadena.
 */

export type EscalationKind = "APPROVAL" | "DECISION" | "URGENT" | "TRANSFER";

export type OptionKind =
  | "DISPATCH_WORKSHOP"
  | "DISPATCH_ALLY"
  | "CONTINUE"
  | "MANUAL"
  | "WAIT"
  | "REASSIGN"
  | "CLOSE"
  | "STILL_WORKING";

export interface EscalationOption {
  id: string;
  kind: OptionKind;
  label: string;
  /** Recurso al que se refiere la opción (workshopId / allyId). */
  ref?: string;
  costCop?: number;
  etaSeconds?: number;
}

export interface StaffTarget {
  staffId: string;
  name: string;
  phone: string;
  role: Staff["role"];
}

export interface EscalationState {
  id: string;
  kind: EscalationKind;
  reason: EscalationReason;
  detail?: string;
  options: EscalationOption[];
  recommendedOptionId?: string;
  chain: StaffTarget[];
  index: number;
  step: "NOTIFIED" | "CALLED";
  stepAt: number;
  startedAt: number;
  cycle: number;
}

export type EscalationAction =
  | { type: "NOTIFY_STAFF"; target: StaffTarget; escalation: EscalationState; reminder: boolean }
  | { type: "CALL_STAFF"; target: StaffTarget; escalationId: string }
  | { type: "NO_STAFF_AVAILABLE"; escalationId: string };

export interface EscalationStep {
  state: EscalationState;
  actions: EscalationAction[];
}

type EscalationConfig = Pick<OperationalConfig, "escalation" | "voice">;

/** Coordinadores activos por prioridad y luego directores activos. */
export function buildEscalationChain(staff: Staff[]): StaffTarget[] {
  const active = staff.filter((s) => s.active).sort((a, b) => a.priority - b.priority);
  const toTarget = (s: Staff): StaffTarget => ({
    staffId: s.staffId,
    name: s.name,
    phone: s.phone,
    role: s.role,
  });
  return [
    ...active.filter((s) => s.role === "COORDINATOR").map(toTarget),
    ...active.filter((s) => s.role === "DIRECTOR").map(toTarget),
  ];
}

export function startEscalation(
  params: {
    id: string;
    kind: EscalationKind;
    reason: EscalationReason;
    detail?: string;
    options: EscalationOption[];
    recommendedOptionId?: string;
  },
  chain: StaffTarget[],
  now: number,
): EscalationStep {
  const state: EscalationState = {
    ...params,
    chain,
    index: 0,
    step: "NOTIFIED",
    stepAt: now,
    startedAt: now,
    cycle: 0,
  };
  if (chain.length === 0)
    return { state, actions: [{ type: "NO_STAFF_AVAILABLE", escalationId: params.id }] };
  const targets = params.kind === "URGENT" ? chain : [chain[0]!];
  return {
    state,
    actions: targets.map((target) => ({ type: "NOTIFY_STAFF", target, escalation: state, reminder: false })),
  };
}

/** Próximo momento en que el escalamiento necesita actuar si nadie responde. */
export function escalationWakeAt(state: EscalationState, config: EscalationConfig): number {
  const wait =
    state.step === "NOTIFIED"
      ? config.escalation.coordinatorResponseSeconds
      : config.escalation.afterCallWaitSeconds;
  return state.stepAt + wait * 1000;
}

/** Avanza la cadena si venció el plazo del paso actual. Sin cambios si aún no vence. */
export function advanceEscalation(
  state: EscalationState,
  now: number,
  config: EscalationConfig,
): EscalationStep {
  if (now < escalationWakeAt(state, config)) return { state, actions: [] };
  if (state.chain.length === 0) {
    return {
      state: { ...state, stepAt: now },
      actions: [{ type: "NO_STAFF_AVAILABLE", escalationId: state.id }],
    };
  }
  const current = state.chain[state.index]!;
  if (state.step === "NOTIFIED" && config.voice.enabled) {
    return {
      state: { ...state, step: "CALLED", stepAt: now },
      actions: [{ type: "CALL_STAFF", target: current, escalationId: state.id }],
    };
  }
  const wraps = state.index + 1 >= state.chain.length;
  const index = wraps ? 0 : state.index + 1;
  const next: EscalationState = {
    ...state,
    index,
    step: "NOTIFIED",
    stepAt: now,
    cycle: wraps ? state.cycle + 1 : state.cycle,
  };
  return {
    state: next,
    actions: [
      { type: "NOTIFY_STAFF", target: next.chain[index]!, escalation: next, reminder: next.cycle > 0 },
    ],
  };
}

export type ResolveResult =
  | { ok: true; option: EscalationOption; staff: StaffTarget }
  | { ok: false; error: "NOT_STAFF" | "UNKNOWN_OPTION" };

/** Valida la respuesta de un coordinador: debe venir de alguien de la cadena y ser una opción ofrecida. */
export function resolveEscalation(state: EscalationState, phone: string, optionId: string): ResolveResult {
  const staff = state.chain.find((s) => s.phone === phone);
  if (!staff) return { ok: false, error: "NOT_STAFF" };
  const option = state.options.find((o) => o.id === optionId);
  if (!option) return { ok: false, error: "UNKNOWN_OPTION" };
  return { ok: true, option, staff };
}
