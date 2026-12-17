import type { OutboundMessage } from "@lorry/channels";
import { TEMPLATE_LANGUAGE, TEMPLATES, cop } from "./render.js";

/** Resumen de cierre para los coordinadores de mantenimiento (sección 3.8). */
export interface CloseSummary {
  orderNumber: string;
  outcome: "CERRADO" | "CANCELADO";
  clientName: string;
  plate: string;
  driverName: string;
  incidentSummary: string;
  tirePosition: string;
  locationText: string;
  resourceLabel: string | null;
  tariffCop: number | null;
  reportedAt: number;
  assignedAt: number | null;
  arrivedAt: number | null;
  closedAt: number | null;
  evidence: string[];
  /** Observaciones: despacho sin fotos, sin foto final, reasignaciones, intervención humana, calificación… */
  notes: string[];
  clientAttributableCause: string | null;
  recurrence: string | null;
}

const TIME_ZONE = "America/Bogota";

export function formatClock(ms: number | null): string {
  if (ms === null) return "—";
  return new Intl.DateTimeFormat("es-CO", {
    timeZone: TIME_ZONE,
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(ms);
}

function params(s: CloseSummary): string[] {
  const status = s.outcome === "CANCELADO" ? "CANCELADO" : "Cerrado";
  return [
    s.orderNumber,
    `${s.clientName} (${status})`,
    s.plate,
    s.driverName,
    s.incidentSummary,
    s.tirePosition,
    s.locationText,
    s.resourceLabel ?? "Sin recurso asignado",
    s.tariffCop !== null ? cop(s.tariffCop) : "—",
    formatClock(s.reportedAt),
    formatClock(s.assignedAt),
    formatClock(s.arrivedAt),
    formatClock(s.closedAt),
    [...s.evidence, ...s.notes].join("; ") || "Sin evidencias",
    s.clientAttributableCause ?? "No identificada",
    s.recurrence ?? "No",
  ];
}

export function renderCloseSummary(s: CloseSummary, windowOpen: boolean): OutboundMessage {
  const p = params(s);
  if (!windowOpen) {
    return { type: "template", name: TEMPLATES.closeSummary, languageCode: TEMPLATE_LANGUAGE, bodyParams: p };
  }
  return {
    type: "text",
    text: [
      `SERVICIO ${s.outcome === "CANCELADO" ? "CANCELADO" : "CERRADO"} #${p[0]}`,
      `${p[1]} · ${p[2]} · ${p[3]}`,
      `Novedad: ${p[4]} · Posición: ${p[5]} · Ubicación: ${p[6]}`,
      `Recurso: ${p[7]} · Tarifa: $${p[8]}`,
      `Tiempos: reporte ${p[9]}, asignación ${p[10]}, llegada ${p[11]}, cierre ${p[12]}`,
      `Evidencias y observaciones: ${p[13]}`,
      `Posible causa atribuible al cliente: ${p[14]} · Reincidencia: ${p[15]}`,
    ].join("\n"),
  };
}
