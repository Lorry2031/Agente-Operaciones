import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { OutboundMessage } from "@lorry/channels";
import type { EscalationState, MessageIntent } from "@lorry/rules";
import {
  TEMPLATES,
  formatClock,
  parseButtonReply,
  payload,
  reasonText,
  renderCloseSummary,
  renderEscalationInteractive,
  renderIntent,
  renderNoEvidenceReport,
  type CaseView,
  type CloseSummary,
} from "../src/index.js";

const view: CaseView = {
  orderNumber: "1042",
  plate: "TCA101",
  clientName: "Transportes Caribe",
  driverName: "Pedro",
  driverPhone: "+15550100001",
  serviceName: "Pinchazo",
  incidentSummary: "Pinchazo llanta delantera",
  tirePosition: "DD1",
  tireSize: "295/80R22.5",
  locationText: "Vía 40 km 5",
  locationReference: "Frente a la bomba",
};

const escalation = (patch: Partial<EscalationState> = {}): EscalationState => ({
  id: "C-1-E1",
  kind: "APPROVAL",
  reason: "APPROVAL_REQUIRED",
  detail: "COPILOT_MODE",
  options: [
    {
      id: "A:AL-001",
      kind: "DISPATCH_ALLY",
      label: "Llantería 1",
      ref: "AL-001",
      costCop: 90000,
      etaSeconds: 900,
    },
    { id: "MAN", kind: "MANUAL", label: "Lo gestiono yo" },
  ],
  recommendedOptionId: "A:AL-001",
  chain: [],
  index: 0,
  step: "NOTIFIED",
  stepAt: 0,
  startedAt: 0,
  cycle: 0,
  ...patch,
});

const ALL_INTENTS: MessageIntent[] = [
  { kind: "WORKSHOP_AVAILABILITY_QUERY" },
  { kind: "WORKSHOP_LOCATION_REQUEST" },
  { kind: "RESOURCE_REMINDER" },
  { kind: "DIRECTOR_LOCATE_WORKSHOPS", minutesWaited: 5, allyAtMinute: 10 },
  { kind: "WORKSHOP_NOT_NEEDED" },
  { kind: "WORKSHOP_ORDER", tariffCop: 0 },
  { kind: "ALLY_ORDER", tariffCop: 90000 },
  { kind: "ORDER_EXPIRED" },
  { kind: "RESOURCE_STATUS_QUERY" },
  { kind: "RESOURCE_FINAL_PHOTO_REMINDER" },
  { kind: "RESOURCE_DRIVER_NOT_ROLLING" },
  { kind: "RESOURCE_CASE_CLOSED" },
  { kind: "RESOURCE_CASE_CANCELLED" },
  { kind: "STAFF_ESCALATION", escalation: escalation(), reminder: false },
  { kind: "STAFF_ALERT", reason: "ACCIDENT" },
  { kind: "STAFF_DECISION_ACK", optionLabel: "Llantería 1" },
  { kind: "STAFF_ALREADY_RESOLVED" },
  { kind: "DRIVER_UPDATE", stage: "SEARCHING" },
  { kind: "DRIVER_UPDATE", stage: "APPROVAL" },
  { kind: "DRIVER_UPDATE", stage: "ESCALATED" },
  { kind: "DRIVER_CONTINUE" },
  { kind: "DRIVER_REASSIGNING" },
  {
    kind: "DRIVER_ASSIGNED",
    resourceType: "WORKSHOP",
    resourceName: "Carro 1",
    resourcePhone: "+1555",
    etaMinutes: 20,
  },
  { kind: "DRIVER_DELAY" },
  { kind: "DRIVER_RESOURCE_ARRIVED" },
  { kind: "DRIVER_CONFIRM_ROLLING", reminder: false },
  { kind: "DRIVER_NOT_ROLLING_ACK" },
  { kind: "DRIVER_RATING_REQUEST" },
  { kind: "DRIVER_CLOSED" },
  { kind: "DRIVER_HUMAN_HANDLING", staffName: "Ana" },
  { kind: "DRIVER_CANCELLED" },
  { kind: "DRIVER_EVIDENCE_REMINDER", closeInMinutes: 5 },
  { kind: "DRIVER_CLOSED_NO_EVIDENCE" },
];

/** Reglas de WhatsApp que, si se rompen, hacen fallar el envío. */
function assertValid(m: OutboundMessage): void {
  switch (m.type) {
    case "text":
      expect(m.text.length).toBeGreaterThan(0);
      expect(m.text.length).toBeLessThanOrEqual(4096);
      break;
    case "buttons":
      expect(m.buttons.length).toBeGreaterThanOrEqual(1);
      expect(m.buttons.length).toBeLessThanOrEqual(3);
      for (const b of m.buttons) {
        expect(b.title.length).toBeLessThanOrEqual(20);
        expect(parseButtonReply(b.id)).not.toBeNull();
      }
      expect(m.body.length).toBeLessThanOrEqual(1024);
      break;
    case "list":
      expect(m.rows.length).toBeLessThanOrEqual(10);
      for (const r of m.rows) {
        expect(r.title.length).toBeLessThanOrEqual(24);
        expect(parseButtonReply(r.id)).not.toBeNull();
      }
      break;
    case "template":
      expect(Object.values(TEMPLATES)).toContain(m.name);
      expect(m.bodyParams.every((p) => p.length > 0)).toBe(true);
      for (const p of m.quickReplyPayloads ?? []) expect(parseButtonReply(p)).not.toBeNull();
      break;
    case "location_request":
      expect(m.body.length).toBeGreaterThan(0);
      break;
    case "image":
      break;
  }
}

describe("renderIntent", () => {
  it.each(ALL_INTENTS.flatMap((i) => [[i.kind, i, true] as const, [i.kind, i, false] as const]))(
    "%s (ventana abierta: %s) produce mensajes válidos",
    (_k, intent, windowOpen) => {
      const out = renderIntent(intent, view, { windowOpen });
      expect(out.length).toBeGreaterThan(0);
      out.forEach(assertValid);
    },
  );

  it("fuera de la ventana solo se envían plantillas (salvo pedido de ubicación y respuestas inmediatas)", () => {
    const immediate = new Set(["WORKSHOP_LOCATION_REQUEST", "STAFF_DECISION_ACK", "STAFF_ALREADY_RESOLVED"]);
    for (const intent of ALL_INTENTS.filter((i) => !immediate.has(i.kind))) {
      for (const m of renderIntent(intent, view, { windowOpen: false })) expect(m.type).toBe("template");
    }
  });

  it("orden al aliado: plantilla con tarifa formateada y botones Aceptar/Rechazar", () => {
    const [m] = renderIntent({ kind: "ALLY_ORDER", tariffCop: 190000 }, view, { windowOpen: false });
    expect(m).toMatchObject({
      type: "template",
      name: "lorry_orden_aliado",
      quickReplyPayloads: ["ORD:1042:A", "ORD:1042:R"],
    });
    expect((m as { bodyParams: string[] }).bodyParams).toHaveLength(11);
    expect((m as { bodyParams: string[] }).bodyParams[2]).toBe("190.000");
    const [open] = renderIntent({ kind: "ALLY_ORDER", tariffCop: 190000 }, view, { windowOpen: true });
    expect(open).toMatchObject({ type: "buttons" });
    expect((open as { body: string }).body).toContain("Tarifa: $190.000");
  });

  it("orden al carro taller: 10 parámetros, sin tarifa", () => {
    const [m] = renderIntent({ kind: "WORKSHOP_ORDER", tariffCop: 0 }, view, { windowOpen: false });
    expect((m as { bodyParams: string[] }).bodyParams).toHaveLength(10);
  });

  it("alerta no urgente fuera de ventana usa la plantilla de actualización", () => {
    const [m] = renderIntent({ kind: "STAFF_ALERT", reason: "CUSTOMER_UPSET", detail: "grita" }, view, {
      windowOpen: false,
    });
    expect(m).toMatchObject({ name: "lorry_actualizacion_caso" });
    expect((m as { bodyParams: string[] }).bodyParams[1]).toContain("Conductor molesto (grita)");
  });

  it("asignación sin ETA y sin nombre de coordinador", () => {
    const [m] = renderIntent(
      {
        kind: "DRIVER_ASSIGNED",
        resourceType: "ALLY",
        resourceName: "Llantería 1",
        resourcePhone: "+1",
        etaMinutes: null,
      },
      view,
      { windowOpen: true },
    );
    expect(m).toEqual({ type: "text", text: "Ya va en camino Llantería 1. Su número: +1." });
    const [h] = renderIntent({ kind: "DRIVER_HUMAN_HANDLING" }, view, { windowOpen: true });
    expect((h as { text: string }).text).toMatch(/^Un coordinador de Lorry/);
    const [r] = renderIntent({ kind: "DRIVER_CONFIRM_ROLLING", reminder: true }, view, { windowOpen: true });
    expect((r as { body: string }).body).toMatch(/^Te recuerdo/);
  });
});

describe("escalamientos a coordinadores", () => {
  it("aprobación fuera de ventana: recomendada, ver opciones y gestionar", () => {
    const [m] = renderIntent({ kind: "STAFF_ESCALATION", escalation: escalation(), reminder: false }, view, {
      windowOpen: false,
    });
    expect(m).toMatchObject({
      name: "lorry_aprobacion_coordinador",
      quickReplyPayloads: ["APR:1042:A:AL-001", "ESC:1042:LIST", "APR:1042:MAN"],
    });
    expect((m as { bodyParams: string[] }).bodyParams[6]).toBe("Llantería 1 · $90.000 · llega en ~15 min");
  });

  it("aprobación sin recomendada usa la primera opción", () => {
    const esc = escalation();
    delete esc.recommendedOptionId;
    const [m] = renderIntent({ kind: "STAFF_ESCALATION", escalation: esc, reminder: false }, view, {
      windowOpen: false,
    });
    expect((m as { quickReplyPayloads: string[] }).quickReplyPayloads[0]).toBe("APR:1042:A:AL-001");
  });

  it("urgente y decisión fuera de ventana", () => {
    const urgent = renderIntent(
      {
        kind: "STAFF_ESCALATION",
        escalation: escalation({ kind: "URGENT", reason: "ACCIDENT" }),
        reminder: false,
      },
      view,
      { windowOpen: false },
    )[0];
    expect(urgent).toMatchObject({
      name: "lorry_escalamiento_urgente",
      quickReplyPayloads: ["APR:1042:MAN"],
    });
    const decision = renderIntent(
      {
        kind: "STAFF_ESCALATION",
        escalation: escalation({
          kind: "DECISION",
          reason: "LATE_ARRIVAL",
          options: [{ id: "WAIT", kind: "WAIT", label: "Esperar" }],
        }),
        reminder: true,
      },
      view,
      { windowOpen: false },
    )[0];
    expect(decision).toMatchObject({
      name: "lorry_decision_coordinador",
      quickReplyPayloads: ["ESC:1042:LIST"],
    });
    const withManual = renderIntent(
      {
        kind: "STAFF_ESCALATION",
        escalation: escalation({ kind: "DECISION", reason: "OUT_OF_CATALOG" }),
        reminder: false,
      },
      view,
      { windowOpen: false },
    )[0];
    expect(withManual).toMatchObject({ quickReplyPayloads: ["ESC:1042:LIST", "APR:1042:MAN"] });
  });

  it("dentro de la ventana: botones con ≤ 3 opciones y lista con más, con costo y tiempo", () => {
    const few = renderEscalationInteractive(view, escalation(), true);
    expect(few.type).toBe("buttons");
    expect((few as { body: string }).body).toMatch(/^RECORDATORIO · Aprobación requerida · Caso #1042/);
    expect((few as { body: string }).body).toContain(
      "• Llantería 1 (recomendada): $90.000 · llega en ~15 min",
    );
    const many = renderEscalationInteractive(
      view,
      escalation({
        kind: "URGENT",
        options: [
          {
            id: "W:CT-01",
            kind: "DISPATCH_WORKSHOP",
            label: "Carro taller con un nombre muy largo",
            costCop: 0,
          },
          { id: "A:1", kind: "DISPATCH_ALLY", label: "Uno", etaSeconds: 60 },
          { id: "A:2", kind: "DISPATCH_ALLY", label: "Dos" },
          { id: "MAN", kind: "MANUAL", label: "Lo gestiono yo" },
        ],
      }),
      false,
    );
    expect(many).toMatchObject({ type: "list", buttonText: "Ver opciones" });
    const rows = (many as { rows: Array<{ title: string; description?: string }> }).rows;
    expect(rows[0]!.title).toHaveLength(24);
    expect(rows[2]).not.toHaveProperty("description");
    expect((many as { body: string }).body).toMatch(/^URGENTE/);
    const decision = renderEscalationInteractive(view, escalation({ kind: "DECISION" }), false);
    expect((decision as { body: string }).body).toMatch(/^Decisión requerida/);
  });

  it("textos de motivo", () => {
    expect(reasonText("ACCIDENT")).toBe("Accidente reportado");
    expect(reasonText("OVER_CAP" as never, "x")).toContain("(x)");
  });
});

describe("botones", () => {
  it("cada payload se puede volver a leer", () => {
    expect(parseButtonReply(payload.workshopAvailability("1042", true))).toEqual({
      kind: "WORKSHOP_AVAILABILITY",
      order: "1042",
      available: true,
    });
    expect(parseButtonReply(payload.workshopAvailability("1042", false))).toMatchObject({ available: false });
    expect(parseButtonReply(payload.workshopOrder("1042", false))).toEqual({
      kind: "WORKSHOP_ORDER",
      order: "1042",
      accepted: false,
    });
    expect(parseButtonReply(payload.allyOrder("1042", true))).toEqual({
      kind: "ALLY_ORDER",
      order: "1042",
      accepted: true,
    });
    expect(parseButtonReply(payload.staffOption("1042", "A:AL-001"))).toEqual({
      kind: "STAFF_OPTION",
      order: "1042",
      optionId: "A:AL-001",
    });
    expect(parseButtonReply(payload.staffShowOptions("1042"))).toEqual({
      kind: "STAFF_SHOW_OPTIONS",
      order: "1042",
    });
    expect(parseButtonReply(payload.arrived("1042"))).toEqual({ kind: "RESOURCE_ARRIVED", order: "1042" });
    expect(parseButtonReply(payload.onTheWay("1042"))).toEqual({
      kind: "RESOURCE_ON_THE_WAY",
      order: "1042",
    });
    expect(parseButtonReply(payload.driverConfirmation("1042", false))).toEqual({
      kind: "DRIVER_CONFIRMATION",
      order: "1042",
      rolling: false,
    });
    expect(parseButtonReply(payload.rating("1042", 4))).toEqual({
      kind: "DRIVER_RATING",
      order: "1042",
      rating: 4,
    });
    expect(parseButtonReply(payload.view("1042"))).toEqual({ kind: "VIEW", order: "1042" });
    expect(parseButtonReply(payload.ack("1042"))).toEqual({ kind: "ACK", order: "1042" });
    expect(parseButtonReply(payload.redispatch("1042"))).toEqual({ kind: "REDISPATCH", order: "1042" });
  });

  it("rechaza IDs desconocidos o malformados", () => {
    for (const bad of ["", "hola", "RAT:1042:6", "WS:1042:X", "ORD::A", "APR:1042:", "WS:1042:Y:extra"]) {
      expect(parseButtonReply(bad)).toBeNull();
    }
  });
});

describe("resumen de cierre", () => {
  const summary: CloseSummary = {
    orderNumber: "1042",
    outcome: "CERRADO",
    clientName: "Transportes Caribe",
    plate: "TCA101",
    driverName: "Pedro",
    incidentSummary: "Pinchazo",
    tirePosition: "DD1",
    locationText: "Vía 40",
    resourceLabel: "Carro taller 1",
    tariffCop: 0,
    reportedAt: Date.UTC(2026, 11, 17, 13, 5),
    assignedAt: Date.UTC(2026, 11, 17, 13, 9),
    arrivedAt: null,
    closedAt: Date.UTC(2026, 11, 17, 14, 0),
    evidence: ["foto llanta", "foto placa"],
    notes: ["calificación 5"],
    clientAttributableCause: null,
    recurrence: null,
  };

  it("plantilla con 16 parámetros y horas de Colombia", () => {
    const m = renderCloseSummary(summary, false);
    expect(m).toMatchObject({ type: "template", name: "lorry_resumen_cierre" });
    const p = (m as { bodyParams: string[] }).bodyParams;
    expect(p).toHaveLength(16);
    expect(p[9]).toBe(formatClock(summary.reportedAt));
    expect(p[9]).toContain("08:05");
    expect(p[11]).toBe("—");
    expect(p[13]).toBe("foto llanta; foto placa; calificación 5");
    expect(p[14]).toBe("No identificada");
  });

  it("texto dentro de la ventana; cancelado sin recurso ni evidencias", () => {
    const m = renderCloseSummary(
      {
        ...summary,
        outcome: "CANCELADO",
        resourceLabel: null,
        tariffCop: null,
        evidence: [],
        notes: [],
        recurrence: "Sí (C-9)",
        clientAttributableCause: "Sobrecarga",
      },
      true,
    );
    const t = (m as { text: string }).text;
    expect(t).toMatch(/^SERVICIO CANCELADO #1042/);
    expect(t).toContain("Recurso: Sin recurso asignado · Tarifa: $—");
    expect(t).toContain("Sin evidencias");
    expect(t).toContain("Reincidencia: Sí (C-9)");
    expect((renderCloseSummary(summary, true) as { text: string }).text).toMatch(/^SERVICIO CERRADO/);
  });
});

describe("documentación de plantillas", () => {
  it("cada plantilla usada está documentada para registrarla en Meta", () => {
    const doc = readFileSync(new URL("../../../docs/whatsapp-templates.md", import.meta.url), "utf8");
    for (const name of Object.values(TEMPLATES)) expect(doc).toContain(`\`${name}\``);
  });
});

describe("cierre sin evidencia", () => {
  it("reporte al coordinador con «Despachar igual», dentro y fuera de la ventana", () => {
    const open = renderNoEvidenceReport(view, { windowOpen: true });
    assertValid(open);
    expect(open).toMatchObject({
      type: "buttons",
      buttons: [
        { id: "RDP:1042", title: "Despachar igual" },
        { id: "ACK:1042", title: "Enterado" },
      ],
    });
    expect((open as { body: string }).body).toContain("no envió las fotos");
    const closed = renderNoEvidenceReport(view, { windowOpen: false });
    assertValid(closed);
    expect(closed).toMatchObject({
      type: "template",
      name: "lorry_cierre_sin_evidencia",
      bodyParams: ["1042", "Pedro", "+15550100001", "TCA101", "Pinchazo llanta delantera", "Vía 40 km 5"],
      quickReplyPayloads: ["RDP:1042", "ACK:1042"],
    });
  });

  it("los mensajes al conductor explican que sin fotos no hay servicio", () => {
    const [reminder] = renderIntent({ kind: "DRIVER_EVIDENCE_REMINDER", closeInMinutes: 5 }, view, {
      windowOpen: true,
    });
    expect((reminder as { text: string }).text).toContain("5 min");
    const [closed] = renderIntent({ kind: "DRIVER_CLOSED_NO_EVIDENCE" }, view, { windowOpen: true });
    expect((closed as { text: string }).text).toContain("no recibimos las fotos");
  });
});
