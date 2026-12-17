import { describe, expect, it } from "vitest";
import {
  EvalHarness,
  MIN,
  PHONES,
  PINCHAZO_INCIDENT,
  diagnose,
  lastToolResult,
  lastUserText,
  photoKey,
  textBlock,
  toolUse,
} from "../src/harness.js";

/*
 * Evals de la fase 1 (sección 9 de la especificación): diez conversaciones de punta a punta con
 * Claude guionado. Lo que se evalúa es el sistema determinista alrededor del modelo: que con las
 * herramientas correctas el caso avance, se escale y se cierre según las reglas 3.2-3.8.
 */
const { DRIVER, CT1, CT2, AL1, AL2, COORD1, COORD2, DIRECTOR, UNKNOWN_DRIVER } = PHONES;

describe("Eval 1 · pinchazo: un carro taller confirma al minuto 2 y el caso se cierra", () => {
  it("diagnóstico → carro taller → llegada → foto final → confirmación → calificación → resumen", async () => {
    const h = new EvalHarness();
    expect(await diagnose(h)).toMatchObject({ outcome: "DISPATCHED" });
    expect(h.templates(CT1)).toContain("lorry_disponibilidad_carro_taller");
    expect(h.templates(CT2)).toContain("lorry_disponibilidad_carro_taller");

    await h.wait(2 * MIN);
    await h.button(CT1, "WS:1001:Y");
    expect(h.lastSent(CT1)).toMatchObject({ type: "location_request" });
    await h.send(CT1, { type: "location", lat: 10.99, lng: -74.79 });
    await h.button(CT2, "WS:1001:N");

    let rec = await h.case();
    expect(rec.workflow).toMatchObject({
      phase: "EN_ROUTE",
      status: "EN_CAMINO",
      assignment: { resource: { id: "CT-01" } },
    });
    const toDriver = h.lastSent(DRIVER);
    expect(toDriver).toMatchObject({ type: "text" });
    expect((toDriver as { text: string }).text).toContain("Carro Taller Norte");

    await h.wait(12 * MIN);
    await h.button(CT1, "ARR:1001");
    await h.wait(25 * MIN);
    await h.photo(CT1, "img-final");
    expect(h.lastSent(DRIVER)).toMatchObject({ type: "buttons" });
    await h.button(DRIVER, "CNF:1001:Y");
    await h.button(DRIVER, "RAT:1001:5");

    rec = await h.case();
    expect(rec.workflow).toMatchObject({ phase: "DONE", status: "CERRADO", rating: 5 });
    expect(rec.facts.photos.map((p) => p.kind)).toEqual(["TIRE", "PLATE", "FINAL"]);
    expect(h.templates(COORD1)).toContain("lorry_resumen_cierre");
    expect(h.sys.metrics.types(rec.caseId)).toEqual(
      expect.arrayContaining(["CASE_OPENED", "ASSIGNED", "CASE_FINISHED"]),
    );
    // Los botones de recursos y del conductor no gastan llamadas a Claude.
    expect(h.agentTurns).toHaveLength(4);
  });
});

describe("Eval 2 · ningún carro taller responde: minuto 5 al director, minuto 10 al aliado", () => {
  it("recordatorio, aviso al director para ubicarlos y orden al aliado más cercano, que acepta", async () => {
    const h = new EvalHarness();
    await diagnose(h);
    await h.wait(5 * MIN);
    expect(h.templates(CT1).filter((n) => n === "lorry_recordatorio_pendiente")).toHaveLength(1);
    expect(h.templates(DIRECTOR)).toContain("lorry_ubicar_carro_taller");
    expect(h.templates(AL1)).toEqual([]);

    await h.wait(5 * MIN);
    expect(h.templates(AL1)).toEqual(["lorry_orden_aliado"]);
    await h.button(AL1, "ORD:1001:A");
    const rec = await h.case();
    expect(rec.workflow.assignment).toMatchObject({ resource: { type: "ALLY", id: "AL-001" } });
    expect(rec.statusHistory.map((s) => s.status)).toContain("BUSCANDO_ALIADO");
  });
});

describe("Eval 3 · el primer aliado rechaza y el segundo acepta", () => {
  it("la orden pasa al siguiente aliado por cercanía", async () => {
    const h = new EvalHarness();
    await diagnose(h);
    await h.wait(10 * MIN);
    await h.button(AL1, "ORD:1001:R");
    expect(h.templates(AL2)).toEqual(["lorry_orden_aliado"]);
    await h.send(AL2, { type: "text", text: "1" });
    const rec = await h.case();
    expect(rec.workflow.assignment).toMatchObject({ resource: { id: "AL-002" } });
    expect(rec.workflow.allyAttempts.map((a) => [a.allyId, a.outcome])).toEqual([
      ["AL-001", "REJECTED"],
      ["AL-002", "ACCEPTED"],
    ]);
  });
});

describe("Eval 4 · cambio de llanta de inventario requiere aprobación", () => {
  it("el coordinador recibe la solicitud con opciones y aprueba con un botón", async () => {
    const h = new EvalHarness();
    await diagnose(h, { service: "CAMBIO_LLANTA" });
    await h.button(CT1, "WS:1001:Y");
    await h.send(CT1, { type: "location", lat: 10.99, lng: -74.79 });
    await h.button(CT2, "WS:1001:N");

    let rec = await h.case();
    expect(rec.workflow.phase).toBe("AWAITING_DECISION");
    expect(rec.workflow.pending?.approvalReasons).toEqual(["TIRE_CHANGE"]);
    expect(h.templates(COORD1)).toContain("lorry_aprobacion_coordinador");
    expect(h.lastSent(CT1)).not.toMatchObject({ type: "buttons" });

    await h.button(COORD1, "APR:1001:W:CT-01");
    rec = await h.case();
    expect(rec.workflow).toMatchObject({
      phase: "EN_ROUTE",
      assignment: { resource: { id: "CT-01" }, approvedBy: "Coordinadora Uno" },
    });
  });
});

describe("Eval 5 · tarifa por encima del tope de $200.000", () => {
  it("no se envía la orden al aliado sin aprobación; aprobada, sale la orden", async () => {
    const h = new EvalHarness();
    await diagnose(h, {
      service: "ESTALLIDO_RIN",
      incident: { incident_type: "ESTALLIDO", summary: "Estallido con rin dañado" },
    });
    // Ningún carro taller presta este servicio: se va directo a aliados.
    expect(h.templates(CT1)).toEqual([]);
    let rec = await h.case();
    expect(rec.workflow.phase).toBe("AWAITING_DECISION");
    expect(rec.workflow.pending).toMatchObject({ resource: { id: "AL-002" }, tariffCop: 250_000 });
    expect(rec.workflow.pending?.approvalReasons).toContain("OVER_CAP");
    expect(h.templates(AL2)).toEqual([]);
    expect(h.templates(COORD1)).toContain("lorry_aprobacion_coordinador");

    await h.button(COORD1, "APR:1001:A:AL-002");
    expect(h.templates(AL2)).toEqual(["lorry_orden_aliado"]);
    await h.button(AL2, "ORD:1001:A");
    rec = await h.case();
    expect(rec.workflow.assignment).toMatchObject({
      resource: { id: "AL-002" },
      approvedBy: "Coordinadora Uno",
    });
  });
});

describe("Eval 6 · accidente: escalamiento urgente, sin despacho automático", () => {
  it("prioriza la seguridad, alerta a coordinadores y no consulta carros talleres", async () => {
    const h = new EvalHarness();
    const dispatch = await diagnose(h, {
      incident: { accident: true, risk_to_people: true, safe_location: false },
      text: "Me estrellé contra un poste y se reventó la llanta, placa TCA101",
    });
    expect(dispatch).toMatchObject({ outcome: "ESCALATED" });
    const rec = await h.case();
    expect(rec.workflow.status).toBe("ESCALADO");
    expect(rec.workflow.escalation).toMatchObject({ kind: "URGENT" });
    expect(h.templates(COORD1)).toContain("lorry_escalamiento_urgente");
    expect(h.templates(CT1)).toEqual([]);
  });
});

describe("Eval 7 · placa no registrada", () => {
  it("escala para decisión; el coordinador decide continuar y arranca la búsqueda", async () => {
    const h = new EvalHarness();
    const dispatch = await diagnose(h, { plate: "XYZ999", text: "Se pinchó la llanta, placa XYZ999" });
    const plateCheck = h.llm.requests
      .flatMap((r) => r.messages)
      .some((m) => typeof m.content !== "string" && JSON.stringify(m.content).includes("NO_REGISTRADA"));
    expect(plateCheck).toBe(true);
    expect(dispatch).toMatchObject({ outcome: "ESCALATED" });
    expect((await h.case()).workflow.escalation).toMatchObject({ kind: "DECISION" });
    expect(h.templates(COORD1)).toContain("lorry_decision_coordinador");

    await h.button(COORD1, "APR:1001:CONT");
    expect((await h.case()).workflow.phase).toBe("WORKSHOP_SEARCH");
    expect(h.templates(CT1)).toContain("lorry_disponibilidad_carro_taller");
  });
});

describe("Eval 8 · el coordinador no responde: siguiente coordinador y luego el director", () => {
  it("cadena de escalamiento por tiempo con el mismo caso", async () => {
    const h = new EvalHarness();
    await diagnose(h, { plate: "XYZ999" });
    expect(h.templates(COORD1)).toContain("lorry_decision_coordinador");
    expect(h.templates(COORD2)).toEqual([]);

    await h.wait(5 * MIN);
    expect(h.sent(COORD2).length).toBeGreaterThan(0);
    expect(h.sent(DIRECTOR).length).toBe(0);

    await h.wait(5 * MIN);
    expect(h.sent(DIRECTOR).length).toBeGreaterThan(0);
    // El director decide: el caso sigue.
    await h.button(DIRECTOR, "APR:1001:CONT");
    expect((await h.case()).workflow.phase).toBe("WORKSHOP_SEARCH");
  });
});

describe("Eval 9 · nota de voz", () => {
  it("el audio se transcribe y Claude lo recibe como texto del conductor", async () => {
    const h = new EvalHarness({ transcript: "se me pinchó una llanta en la circunvalar, placa TCA101" });
    let seen = "";
    h.claude(
      (req) => {
        seen = lastUserText(req);
        return [toolUse("identify_vehicle", { plate: "TCA101" })];
      },
      [textBlock("Listo Carlos, ¿me compartes tu ubicación?")],
    );
    h.sys.channel.registerMedia("aud-1", { data: new Uint8Array([1]), mimeType: "audio/ogg" });
    await h.send(DRIVER, { type: "audio", mediaId: "aud-1" });
    expect(seen).toContain("[audio] se me pinchó una llanta");
    expect((await h.case()).facts.plate).toBe("TCA101");

    const muda = new EvalHarness({ transcript: null });
    let seen2 = "";
    muda.claude((req) => {
      seen2 = lastUserText(req);
      return [textBlock("No pude escuchar el audio, ¿me lo escribes por favor?")];
    });
    muda.sys.channel.registerMedia("aud-2", { data: new Uint8Array([1]), mimeType: "audio/ogg" });
    await muda.send(DRIVER, { type: "audio", mediaId: "aud-2" });
    expect(seen2).toContain("audio que no se pudo transcribir");
    expect(muda.lastSent(DRIVER)).toMatchObject({ type: "text" });
  });
});

describe("Eval 10 · webhooks duplicados", () => {
  it("un mensaje repetido no genera otra respuesta ni otra llamada a Claude", async () => {
    const h = new EvalHarness();
    h.claude([textBlock("Hola Carlos, ¿qué le pasó al vehículo?")]);
    const m = h.message(DRIVER, { type: "text", text: "hola, necesito ayuda" }, "wamid.DUP");
    await h.deliver(m, m);
    await h.deliver(m);
    expect(h.llm.requests).toHaveLength(1);
    expect(h.sent(DRIVER).filter((x) => x.type === "text")).toHaveLength(1);

    // Un botón repetido tampoco duplica la decisión.
    const g = new EvalHarness();
    await diagnose(g);
    const yes = g.message(CT1, { type: "interactive", replyId: "WS:1001:Y" }, "wamid.BTN");
    await g.deliver(yes);
    const before = g.sent(CT1).length;
    await g.deliver(yes);
    expect(g.sent(CT1).length).toBe(before);
  });

  it("si el proceso falló tras guardar el mensaje, el reintento sí lo procesa", async () => {
    const h = new EvalHarness();
    const m = h.message(UNKNOWN_DRIVER, { type: "text", text: "hola" }, "wamid.RETRY");
    h.claude(() => {
      throw new Error("Bedrock no disponible");
    });
    // El agente responde con el mensaje de respaldo y escala: el proceso no falla.
    await h.deliver(m);
    expect(h.lastSent(UNKNOWN_DRIVER)).toMatchObject({ type: "text" });
    expect(h.stored.get("wamid.RETRY")).toEqual({ processed: true });
  });
});

describe("Eval 11 · sin fotos no se despacha (decisión de Lorry, 2026-12-17)", () => {
  /** Conversación hasta pedir despacho sin haber recibido ninguna foto. */
  async function withoutPhotos(h: EvalHarness): Promise<Record<string, unknown>> {
    h.claude(
      [toolUse("identify_vehicle", { plate: "TCA101" })],
      [toolUse("record_incident", PINCHAZO_INCIDENT)],
      [toolUse("classify_service", { service_code: "PINCHAZO" })],
      [toolUse("request_location", {}), toolUse("request_photos", {})],
      [textBlock("Comparte tu ubicación y envíame una foto de la llanta y otra de la placa.")],
    );
    await h.driver("Se me pinchó la llanta delantera izquierda, placa TCA101");
    let dispatch: Record<string, unknown> = {};
    h.claude([toolUse("start_dispatch", {})], (req) => {
      dispatch = lastToolResult(req);
      return [textBlock("Sin las fotos no puedo enviarte el técnico. ¿Me las compartes, por favor?")];
    });
    await h.send(DRIVER, { type: "location", lat: 10.98, lng: -74.8 });
    return dispatch;
  }

  it("recordatorio al minuto 5, cierre al 10 con reporte, y el coordinador despacha igual", async () => {
    const h = new EvalHarness();
    expect(await withoutPhotos(h)).toMatchObject({
      outcome: "MISSING",
      missing: ["TIRE_PHOTO", "PLATE_PHOTO"],
    });
    expect(h.templates(CT1)).toEqual([]);

    await h.wait(5 * MIN);
    expect((h.lastSent(DRIVER) as { text: string }).text).toContain("foto de la llanta");
    await h.wait(5 * MIN);
    expect(await h.case()).toMatchObject({ workflow: { status: "CANCELADO", closeReason: "NO_EVIDENCE" } });
    expect(h.templates(COORD1)).toContain("lorry_cierre_sin_evidencia");
    expect(h.templates(COORD1)).not.toContain("lorry_resumen_cierre");
    expect(h.templates(CT1)).toEqual([]);

    await h.button(COORD1, "RDP:1001");
    const fresh = await h.case("C-1002");
    expect(fresh.workflow).toMatchObject({ phase: "WORKSHOP_SEARCH", dispatchWithoutPhotos: true });
    expect(fresh.facts.evidenceWaivedBy).toBe("Coordinadora Uno");
    expect(h.templates(CT1)).toContain("lorry_disponibilidad_carro_taller");
  });

  it("si las fotos llegan antes del minuto 10 no se cierra y se despacha", async () => {
    const h = new EvalHarness();
    await withoutPhotos(h);
    await h.wait(7 * MIN);
    h.claude(
      (req) => [
        toolUse("assess_photo", { photo_key: photoKey(req), kind: "TIRE", conclusive: true, notes: "ok" }),
      ],
      [textBlock("Gracias, falta la placa.")],
    );
    await h.photo(DRIVER, "img-llanta");
    h.claude(
      (req) => [
        toolUse("assess_photo", { photo_key: photoKey(req), kind: "PLATE", conclusive: true, notes: "ok" }),
      ],
      [toolUse("start_dispatch", {})],
      [textBlock("Listo, ya busco el técnico.")],
    );
    await h.photo(DRIVER, "img-placa");
    await h.wait(10 * MIN);
    const rec = await h.case();
    expect(rec.workflow.closeReason).toBeUndefined();
    expect(rec.workflow.dispatchWithoutPhotos).toBe(false);
    expect(h.templates(CT1)).toContain("lorry_disponibilidad_carro_taller");
  });
});
