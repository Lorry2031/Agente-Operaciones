import { describe, expect, it } from "vitest";
import { initialWorkflowState } from "@lorry/rules";
import { buildCaseView, buildCloseSummary, emptyFacts, mapsLink, type CaseRecord } from "../src/index.js";

function record(): CaseRecord {
  return {
    caseId: "C-1001",
    orderNumber: "1001",
    driverPhone: "15550100001",
    version: 1,
    createdAt: 0,
    updatedAt: 0,
    workflow: initialWorkflowState({ caseId: "C-1001", now: 0, staff: [] }),
    facts: emptyFacts(),
    wakeAt: null,
    statusHistory: [],
  };
}

describe("vista del caso y resumen", () => {
  it("sin datos: marcadores 'Por confirmar' y sin recurso", () => {
    const v = buildCaseView(record());
    expect(v).toMatchObject({
      plate: "Por confirmar",
      driverName: "Conductor",
      locationText: "Por confirmar",
      locationReference: "Sin referencia",
    });
    const s = buildCloseSummary(record());
    expect(s).toMatchObject({
      outcome: "CERRADO",
      resourceLabel: null,
      tariffCop: null,
      assignedAt: null,
      recurrence: null,
      evidence: [],
    });
  });

  it("con historia completa arma evidencias, notas, reincidencia y recurso reasignado", () => {
    const r = record();
    r.facts.location = { lat: 10.98, lng: -74.8 };
    r.facts.incidentType = "ESTALLIDO";
    r.facts.photos = [
      { kind: "TIRE", key: "a", at: 0, from: "DRIVER" },
      { kind: "FINAL", key: "b", at: 1, from: "RESOURCE" },
    ];
    r.facts.observations = ["llanta reencauchada"];
    r.facts.clientAttributableCause = "sobrepeso";
    r.facts.recurrence = { recurrence: true, sameTire: true, relatedCaseIds: ["C-900"] };
    r.facts.evidenceWaivedBy = "Ana";
    r.facts.previousCaseId = "C-899";
    r.workflow = {
      ...r.workflow,
      status: "CANCELADO",
      dispatchWithoutPhotos: true,
      finalPhotoMissing: true,
      reassignments: 1,
      humanInvolved: true,
      urgentAlerts: 2,
      rating: 4,
      onSiteAt: 5,
      closedAt: 9,
      assignmentHistory: [
        {
          resource: { type: "ALLY", id: "AL-1", name: "Llantería", phone: "1" },
          tariffCop: 80000,
          assignedAt: 3,
          expectedArrivalAt: 4,
          approvedBy: "Ana",
        },
      ],
    };
    expect(buildCaseView(r).locationText).toBe(mapsLink(10.98, -74.8));
    expect(buildCaseView(r).incidentSummary).toBe("ESTALLIDO");
    const s = buildCloseSummary(r);
    expect(s).toMatchObject({
      outcome: "CANCELADO",
      resourceLabel: "Aliado Llantería",
      tariffCop: 80000,
      assignedAt: 3,
      arrivedAt: 5,
      closedAt: 9,
      evidence: ["foto llanta", "foto final"],
      clientAttributableCause: "sobrepeso",
      recurrence: "Sí, misma llanta (C-900)",
    });
    expect(s.notes).toEqual([
      "despachado sin fotos (autorizó Ana)",
      "reabre el caso C-899, cerrado sin evidencia",
      "sin foto final del recurso",
      "reasignado 1 vez/veces",
      "aprobó Ana",
      "intervino un coordinador",
      "alertas urgentes: 2",
      "calificación 4/5",
      "llanta reencauchada",
    ]);
    r.facts.recurrence = { recurrence: true, sameTire: false, relatedCaseIds: ["C-1"] };
    expect(buildCloseSummary(r).recurrence).toBe("Sí (C-1)");
  });
});
