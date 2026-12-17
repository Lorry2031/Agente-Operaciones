import type { CaseView, CloseSummary } from "@lorry/templates";
import type { CaseRecord } from "./types.js";

const UNKNOWN = "Por confirmar";

export function mapsLink(lat: number, lng: number): string {
  return `https://maps.google.com/?q=${lat.toFixed(6)},${lng.toFixed(6)}`;
}

/** Datos del caso para los mensajes a terceros. Sin datos innecesarios del conductor. */
export function buildCaseView(record: CaseRecord): CaseView {
  const f = record.facts;
  const loc = f.location;
  const locationText = loc ? [loc.address, mapsLink(loc.lat, loc.lng)].filter(Boolean).join(" · ") : UNKNOWN;
  return {
    orderNumber: record.orderNumber,
    plate: f.plate ?? UNKNOWN,
    clientName: f.clientName ?? UNKNOWN,
    driverName: f.driverName ?? "Conductor",
    driverPhone: record.driverPhone,
    serviceName: f.serviceName ?? UNKNOWN,
    incidentSummary: f.incidentSummary ?? f.incidentType ?? UNKNOWN,
    tirePosition: f.tirePosition ?? UNKNOWN,
    tireSize: f.tireSize ?? UNKNOWN,
    locationText,
    locationReference: loc?.reference ?? "Sin referencia",
  };
}

export function buildCloseSummary(record: CaseRecord): CloseSummary {
  const f = record.facts;
  const w = record.workflow;
  const a = w.assignment ?? w.assignmentHistory[w.assignmentHistory.length - 1];
  const view = buildCaseView(record);
  const evidence: string[] = [];
  const count = (kind: string) => f.photos.filter((p) => p.kind === kind).length;
  if (count("TIRE")) evidence.push("foto llanta");
  if (count("PLATE")) evidence.push("foto placa");
  if (count("FINAL")) evidence.push("foto final");

  const notes: string[] = [];
  if (w.dispatchWithoutPhotos)
    notes.push(`despachado sin fotos (autorizó ${f.evidenceWaivedBy ?? "un coordinador"})`);
  if (f.previousCaseId) notes.push(`reabre el caso ${f.previousCaseId}, cerrado sin evidencia`);
  if (w.finalPhotoMissing) notes.push("sin foto final del recurso");
  if (w.reassignments > 0) notes.push(`reasignado ${w.reassignments} vez/veces`);
  if (a?.approvedBy) notes.push(`aprobó ${a.approvedBy}`);
  if (w.humanInvolved) notes.push("intervino un coordinador");
  if (w.urgentAlerts > 0) notes.push(`alertas urgentes: ${w.urgentAlerts}`);
  if (w.rating !== undefined) notes.push(`calificación ${w.rating}/5`);
  notes.push(...f.observations);

  const recurrence = f.recurrence?.recurrence
    ? `Sí${f.recurrence.sameTire ? ", misma llanta" : ""} (${f.recurrence.relatedCaseIds.join(", ")})`
    : null;

  return {
    orderNumber: record.orderNumber,
    outcome: w.status === "CANCELADO" ? "CANCELADO" : "CERRADO",
    clientName: view.clientName,
    plate: view.plate,
    driverName: view.driverName,
    incidentSummary: view.incidentSummary,
    tirePosition: view.tirePosition,
    locationText: view.locationText,
    resourceLabel: a
      ? `${a.resource.type === "WORKSHOP" ? "Carro taller" : "Aliado"} ${a.resource.name}`
      : null,
    tariffCop: a ? a.tariffCop : null,
    reportedAt: record.createdAt,
    assignedAt: a ? a.assignedAt : null,
    arrivedAt: w.onSiteAt ?? null,
    closedAt: w.closedAt ?? null,
    evidence,
    notes,
    clientAttributableCause: f.clientAttributableCause ?? null,
    recurrence,
  };
}
