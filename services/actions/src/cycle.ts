import type { CaseEngine, CaseRecord, CaseRepository } from "@lorry/engine";

/** Tope de una espera: si algo falla en el camino, el caso se reevalúa al menos una vez al día. */
export const MAX_WAIT_SECONDS = 86_400;

export interface CycleInput {
  caseId: string;
}

export interface DecideOutput {
  caseId: string;
  done: boolean;
  /** Segundos hasta el próximo despertar (TimeoutSecondsPath de la espera). */
  waitSeconds: number;
}

export function waitSecondsFor(wakeAt: number | null, now: number): number {
  if (wakeAt === null) return MAX_WAIT_SECONDS;
  return Math.min(MAX_WAIT_SECONDS, Math.max(1, Math.ceil((wakeAt - now) / 1000)));
}

/**
 * Paso «Decidir» del ciclo de Step Functions (ADR-0011): entrega un TIMER al motor, que ejecuta lo
 * que esté vencido (recordatorios, escalamientos, cierre), y responde cuánto esperar.
 */
export async function decideStep(
  deps: { engine: Pick<CaseEngine, "handle">; repo: Pick<CaseRepository, "get"> },
  input: CycleInput,
  now: () => number,
): Promise<DecideOutput> {
  const current = await deps.repo.get(input.caseId);
  if (!current || current.workflow.phase === "DONE")
    return { caseId: input.caseId, done: true, waitSeconds: 0 };
  const { record } = await deps.engine.handle(input.caseId, { type: "TIMER" });
  const done = record.workflow.phase === "DONE" || record.wakeAt === null;
  return { caseId: input.caseId, done, waitSeconds: done ? 0 : waitSecondsFor(record.wakeAt, now()) };
}

export interface WaitRegistry {
  get(caseId: string): Promise<CaseRecord | null>;
  /** Guarda el token solo si la versión no cambió; false si el caso cambió entretanto. */
  registerWait(record: CaseRecord, token: string, waitUntil: number): Promise<boolean>;
}

export interface RegisterWaitInput extends CycleInput {
  token: string;
  waitSeconds: number;
}

export type RegisterWaitOutcome = "REGISTERED" | "RELEASED_DONE" | "RELEASED_DUE" | "RELEASED_CHANGED";

/**
 * Paso «Esperar» (`.waitForTaskToken`): guarda el token para que el motor pueda despertar el caso
 * antes de tiempo. Si mientras Decidir corría llegó un mensaje que adelantó el próximo despertar,
 * libera el token de inmediato: así no se pierde un tiempo por una carrera.
 */
export async function registerWaitStep(
  deps: { repo: WaitRegistry; release: (token: string, caseId: string) => Promise<void>; now: () => number },
  input: RegisterWaitInput,
): Promise<RegisterWaitOutcome> {
  const now = deps.now();
  const record = await deps.repo.get(input.caseId);
  const release = async (outcome: RegisterWaitOutcome) => {
    await deps.release(input.token, input.caseId);
    return outcome;
  };
  if (!record || record.workflow.phase === "DONE" || record.wakeAt === null) return release("RELEASED_DONE");
  const waitUntil = now + input.waitSeconds * 1000;
  // Un segundo de holgura por el redondeo de waitSeconds.
  if (record.wakeAt <= now || record.wakeAt < waitUntil - 1000) return release("RELEASED_DUE");
  return (await deps.repo.registerWait(record, input.token, waitUntil))
    ? "REGISTERED"
    : release("RELEASED_CHANGED");
}

export interface StuckReport {
  open: number;
  /** Casos cuyo próximo despertar venció hace más del margen: el ciclo no está corriendo. */
  overdue: string[];
  /** Casos abiertos sin ninguna actividad en mucho tiempo (alerta operativa, no técnica). */
  stale: string[];
}

export function stuckReport(
  records: CaseRecord[],
  now: number,
  thresholds: { overdueMs: number; staleMs: number } = { overdueMs: 5 * 60_000, staleMs: 6 * 3_600_000 },
): StuckReport {
  const open = records.filter((r) => r.workflow.phase !== "DONE");
  return {
    open: open.length,
    overdue: open
      .filter((r) => r.wakeAt !== null && now - r.wakeAt > thresholds.overdueMs)
      .map((r) => r.caseId),
    stale: open.filter((r) => now - r.updatedAt > thresholds.staleMs).map((r) => r.caseId),
  };
}
