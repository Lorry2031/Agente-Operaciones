/**
 * Reincidencia (tabla 3.3): misma llanta o mismo vehículo con otra novedad reciente.
 * Se atiende igual; solo se marca en el resumen.
 */
export interface PastCase {
  caseId: string;
  plate: string;
  tirePosition?: string;
  reportedAt: number;
}

export interface RecurrenceResult {
  recurrence: boolean;
  sameTire: boolean;
  relatedCaseIds: string[];
}

export function detectRecurrence(
  current: { caseId: string; plate: string; tirePosition?: string },
  history: PastCase[],
  windowDays: number,
  now: number,
): RecurrenceResult {
  const since = now - windowDays * 86_400_000;
  const related = history.filter(
    (c) =>
      c.caseId !== current.caseId &&
      c.plate === current.plate &&
      c.reportedAt >= since &&
      c.reportedAt <= now,
  );
  const sameTire =
    !!current.tirePosition && related.some((c) => c.tirePosition && c.tirePosition === current.tirePosition);
  return { recurrence: related.length > 0, sameTire, relatedCaseIds: related.map((c) => c.caseId) };
}
