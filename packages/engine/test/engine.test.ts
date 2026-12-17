import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { InboundMessage } from "@lorry/domain";
import { InMemoryDirectory, isEntityKind, snapshotFromCsv, type EntityKind } from "@lorry/providers";
import { VersionConflictError, createLocalSystem, type CaseFacts, type LocalSystem } from "../src/index.js";

const FIXTURES = fileURLToPath(new URL("../../../tools/simulator/fixtures/directorio", import.meta.url));
function directory() {
  const files: Partial<Record<EntityKind, string>> = {};
  for (const name of readdirSync(FIXTURES)) {
    const kind = name.replace(/\.csv$/, "");
    if (isEntityKind(kind)) files[kind] = readFileSync(join(FIXTURES, name), "utf8");
  }
  return new InMemoryDirectory(snapshotFromCsv(files).snapshot);
}

const DRIVER = "15550100001";
const CT1 = "15550100101";
const CT2 = "15550100102";
const AL1 = "15550100201";
const COORD1 = "15550100301";
const SEC = 1000;
const MIN = 60 * SEC;

let seq = 0;
function inbound(from: string, content: InboundMessage["content"], timestamp: number): InboundMessage {
  return { channel: "simulator", messageId: `m${++seq}`, from, timestamp, content };
}

/** Hechos completos de un pinchazo del vehículo TCA101 en Barranquilla. */
function readyFacts(f: CaseFacts): void {
  f.driverName = "Carlos Prueba";
  f.plate = "TCA101";
  f.clientId = "CLI-001";
  f.clientName = "Transportes del Caribe SAS";
  f.vehicleCheck = "FOUND_ACTIVE";
  f.location = { lat: 10.98, lng: -74.8, address: "Vía 40 con calle 77" };
  f.incidentType = "PINCHAZO";
  f.incidentSummary = "Pinchazo llanta delantera izquierda";
  f.tirePosition = "E1-IZQ";
  f.tireSize = "295/80R22.5";
  f.hasSpare = true;
  f.safeLocation = true;
  f.passengersOrCargo = "carga seca";
  f.serviceCode = "PINCHAZO";
  f.serviceName = "Reparación de pinchazo en vía";
  f.serviceCheck = "IN_CATALOG";
  f.tirePhotoConclusive = true;
  f.photos.push(
    { kind: "TIRE", key: "k1", at: 0, from: "DRIVER" },
    { kind: "PLATE", key: "k2", at: 0, from: "DRIVER" },
  );
}

async function newCase(sys: LocalSystem, config?: unknown) {
  void config;
  await sys.activity.recordInbound(DRIVER, sys.clock.now());
  const { record } = await sys.engine.openCase(DRIVER);
  return record;
}

const sentTo = (sys: LocalSystem, phone: string) => sys.channel.sentTo(phone).map((m) => m.message);

describe("CaseEngine + InboundRouter", () => {
  it("abre un caso por conductor y reutiliza el abierto", async () => {
    const sys = createLocalSystem({ directory: directory() });
    const a = await sys.engine.openCase(DRIVER);
    const b = await sys.engine.openCase(DRIVER);
    expect(a.created).toBe(true);
    expect(b).toMatchObject({ created: false, record: { caseId: a.record.caseId } });
    expect(a.record).toMatchObject({
      orderNumber: "1001",
      caseId: "C-1001",
      wakeAt: sys.clock.now() + 20 * MIN,
    });
    expect(a.record.workflow.staff.map((s) => s.staffId)).toEqual(["STF-01", "STF-02", "STF-09"]);
    expect(sys.scheduler.wakes.get("C-1001")).toBe(a.record.wakeAt);
    expect(sys.metrics.types()).toEqual(["CASE_OPENED"]);
  });

  it("flujo completo: carro taller confirma con ubicación, llega, foto final, cierre y resumen", async () => {
    const sys = createLocalSystem({ directory: directory(), config: { copilotMode: false } });
    const rec = await newCase(sys);
    const t0 = sys.clock.now();
    await sys.engine.updateFacts(rec.caseId, readyFacts);
    expect(await sys.engine.evaluateDispatch(rec.caseId)).toEqual({ outcome: "DISPATCHED" });

    // Ventana cerrada con los carros talleres: plantilla con botones.
    const [query] = sentTo(sys, CT1);
    expect(query).toMatchObject({
      type: "template",
      name: "lorry_disponibilidad_carro_taller",
      quickReplyPayloads: ["WS:1001:Y", "WS:1001:N"],
    });

    sys.clock.set(t0 + 2 * MIN);
    expect(
      await sys.router.route(inbound(CT1, { type: "interactive", replyId: "WS:1001:Y" }, sys.clock.now())),
    ).toEqual({
      handled: true,
      caseId: rec.caseId,
      note: "WORKSHOP_REPLY",
    });
    // Ya escribió: ahora la ventana está abierta y se le pide la ubicación.
    expect(sentTo(sys, CT1).at(-1)).toMatchObject({ type: "location_request" });
    sys.clock.set(t0 + 2 * MIN + 20 * SEC);
    await sys.router.route(inbound(CT1, { type: "location", lat: 10.99, lng: -74.79 }, sys.clock.now()));
    await sys.router.route(inbound(CT2, { type: "interactive", replyId: "WS:1001:N" }, sys.clock.now()));

    let current = (await sys.repo.get(rec.caseId))!;
    expect(current.workflow.phase).toBe("EN_ROUTE");
    expect(current.workflow.assignment).toMatchObject({ resource: { id: "CT-01" } });
    expect(current.workflow.assignment!.etaSeconds).toBeGreaterThan(0);
    const driverMsgs = sentTo(sys, DRIVER);
    expect(driverMsgs.at(-1)).toMatchObject({ type: "text" });
    expect((driverMsgs.at(-1) as { text: string }).text).toContain("Carro Taller Norte");
    expect(sentTo(sys, CT1).at(-1)).toMatchObject({ type: "buttons" });

    // Llega (botón) y envía la foto final (imagen).
    await sys.router.route(
      inbound(CT1, { type: "interactive", replyId: "ARR:1001" }, sys.clock.advance(10 * MIN)),
    );
    sys.channel.registerMedia("img-final", { data: new Uint8Array([1, 2, 3]), mimeType: "image/jpeg" });
    const photo = await sys.router.route(
      inbound(CT1, { type: "image", mediaId: "img-final" }, sys.clock.advance(20 * MIN)),
    );
    expect(photo).toMatchObject({ handled: true, note: "FINAL_PHOTO" });
    expect(sys.media.objects.size).toBe(1);

    // El conductor confirma y califica con los botones.
    expect(sentTo(sys, DRIVER).at(-1)).toMatchObject({ type: "buttons" });
    await sys.activity.recordInbound(DRIVER, sys.clock.now());
    await sys.router.route(
      inbound(DRIVER, { type: "interactive", replyId: "CNF:1001:Y" }, sys.clock.advance(MIN)),
    );
    await sys.router.route(
      inbound(DRIVER, { type: "interactive", replyId: "RAT:1001:5" }, sys.clock.advance(MIN)),
    );

    current = (await sys.repo.get(rec.caseId))!;
    expect(current.workflow).toMatchObject({ phase: "DONE", status: "CERRADO", rating: 5 });
    expect(current.facts.photos.map((p) => p.kind)).toEqual(["TIRE", "PLATE", "FINAL"]);
    expect(current.statusHistory.map((s) => s.status)).toEqual([
      "NUEVO",
      "IDENTIFICANDO",
      "DIAGNOSTICANDO",
      "BUSCANDO_CARRO_TALLER",
      "ASIGNADO",
      "EN_CAMINO",
      "EN_SITIO",
      "TERMINADO_SIN_CONFIRMAR",
      "CERRADO",
    ]);
    // Resumen a los coordinadores (ventana cerrada → plantilla).
    expect(sentTo(sys, COORD1).at(-1)).toMatchObject({ type: "template", name: "lorry_resumen_cierre" });
    expect(sys.metrics.types(rec.caseId)).toContain("CASE_FINISHED");
    expect(sys.scheduler.wakes.has(rec.caseId)).toBe(false);
    // El índice de participantes quedó limpio.
    expect(await sys.participants.get(CT1)).toBeNull();
  });

  it("sin confirmación de carros talleres: minuto 10 al aliado, que acepta respondiendo 1", async () => {
    const sys = createLocalSystem({ directory: directory(), config: { copilotMode: false } });
    const rec = await newCase(sys);
    const t0 = sys.clock.now();
    await sys.engine.updateFacts(rec.caseId, readyFacts);
    await sys.engine.evaluateDispatch(rec.caseId);
    await sys.runUntil(t0 + 10 * MIN);
    const order = sentTo(sys, AL1).at(-1);
    expect(order).toMatchObject({
      type: "template",
      name: "lorry_orden_aliado",
      quickReplyPayloads: ["ORD:1001:A", "ORD:1001:R"],
    });
    expect(await sys.router.route(inbound(AL1, { type: "text", text: " 1 " }, t0 + 11 * MIN))).toMatchObject({
      note: "ALLY_REPLY",
    });
    expect((await sys.repo.get(rec.caseId))!.workflow.assignment?.resource.id).toBe("AL-001");
    expect(sys.metrics.types(rec.caseId)).toEqual(
      expect.arrayContaining(["WORKSHOP_REMINDER", "DIRECTOR_LOCATE_WORKSHOPS", "ALLY_OFFERED", "ASSIGNED"]),
    );
  });

  it("copiloto: el coordinador ve opciones y aprueba con un botón", async () => {
    const sys = createLocalSystem({ directory: directory() });
    const rec = await newCase(sys);
    await sys.engine.updateFacts(rec.caseId, readyFacts);
    await sys.engine.evaluateDispatch(rec.caseId);
    await sys.router.route(inbound(CT1, { type: "interactive", replyId: "WS:1001:Y" }, sys.clock.now()));
    await sys.router.route(inbound(CT2, { type: "interactive", replyId: "WS:1001:N" }, sys.clock.now()));
    await sys.router.route(inbound(CT1, { type: "location", lat: 10.99, lng: -74.79 }, sys.clock.now()));
    expect(sentTo(sys, COORD1).at(-1)).toMatchObject({
      type: "template",
      name: "lorry_aprobacion_coordinador",
    });

    expect(
      await sys.router.route(
        inbound(COORD1, { type: "interactive", replyId: "ESC:1001:LIST" }, sys.clock.now()),
      ),
    ).toMatchObject({ note: "OPTIONS_SENT" });
    expect(sentTo(sys, COORD1).at(-1)).toMatchObject({ type: "list", buttonText: "Ver opciones" });
    // Texto libre de un coordinador con escalamiento abierto: se le reenvían las opciones.
    expect(
      await sys.router.route(inbound(COORD1, { type: "text", text: "ok" }, sys.clock.now())),
    ).toMatchObject({ note: "OPTIONS_SENT" });
    await sys.router.route(
      inbound(COORD1, { type: "interactive", replyId: "APR:1001:W:CT-01" }, sys.clock.now()),
    );
    expect((await sys.repo.get(rec.caseId))!.workflow.assignment).toMatchObject({
      approvedBy: "Coordinadora Uno",
    });
  });

  it("triage: accidente escala urgente; datos faltantes se informan; sin fotos no se despacha", async () => {
    const sys = createLocalSystem({ directory: directory() });
    const rec = await newCase(sys);
    expect(await sys.engine.evaluateDispatch(rec.caseId)).toMatchObject({
      outcome: "MISSING",
      missing: expect.arrayContaining(["LOCATION", "PLATE"]),
    });

    await sys.engine.updateFacts(rec.caseId, (f) => {
      readyFacts(f);
      f.photos = [];
      f.photosRequestedAt = sys.clock.now();
    });
    expect(await sys.engine.evaluateDispatch(rec.caseId)).toEqual({
      outcome: "MISSING",
      missing: ["TIRE_PHOTO", "PLATE_PHOTO"],
    });
    expect((await sys.repo.get(rec.caseId))!.workflow.evidenceWait).toMatchObject({ reminded: false });
    expect(sentTo(sys, CT1)).toEqual([]);

    const other = createLocalSystem({ directory: directory() });
    const r2 = await newCase(other);
    await other.engine.updateFacts(r2.caseId, (f) => {
      readyFacts(f);
      f.safety.accident = true;
    });
    expect(await other.engine.evaluateDispatch(r2.caseId)).toEqual({
      outcome: "ESCALATED",
      reason: "ACCIDENT",
      kind: "URGENT",
    });
    for (const t of [
      ["humanRequested", "TRANSFER"],
      ["vehicleCheck", "DECISION"],
    ] as const) {
      const s = createLocalSystem({ directory: directory() });
      const r = await newCase(s);
      await s.engine.updateFacts(r.caseId, (f) => {
        readyFacts(f);
        if (t[0] === "humanRequested") f.humanRequested = true;
        else f.vehicleCheck = "NO_CONTRACT";
      });
      expect(await s.engine.evaluateDispatch(r.caseId)).toMatchObject({ outcome: "ESCALATED", kind: t[1] });
    }
  });

  it("cierre sin evidencia: recordatorio, cierre, reporte y «Despachar igual» abre una orden nueva", async () => {
    const sys = createLocalSystem({ directory: directory(), config: { copilotMode: false } });
    const rec = await newCase(sys);
    const t0 = sys.clock.now();
    await sys.engine.updateFacts(rec.caseId, (f) => {
      readyFacts(f);
      f.photos = [];
      f.tirePhotoConclusive = null;
      f.photosRequestedAt = t0;
    });
    expect(await sys.engine.evaluateDispatch(rec.caseId)).toMatchObject({ outcome: "MISSING" });

    await sys.runUntil(t0 + 5 * MIN);
    const reminder = sentTo(sys, DRIVER).at(-1) as { text: string };
    expect(reminder.text).toContain("foto de la llanta");
    await sys.runUntil(t0 + 10 * MIN);
    const closed = (await sys.repo.get(rec.caseId))!;
    expect(closed.workflow).toMatchObject({ phase: "DONE", status: "CANCELADO", closeReason: "NO_EVIDENCE" });
    expect((sentTo(sys, DRIVER).at(-1) as { text: string }).text).toContain("no recibimos las fotos");
    expect(sentTo(sys, COORD1).at(-1)).toMatchObject({
      type: "template",
      name: "lorry_cierre_sin_evidencia",
      quickReplyPayloads: ["RDP:1001", "ACK:1001"],
    });
    expect(sentTo(sys, CT1)).toEqual([]);

    // Solo el personal del caso puede despachar igual.
    const r = (from: string) =>
      sys.router.route(inbound(from, { type: "interactive", replyId: "RDP:1001" }, sys.clock.now()));
    expect(await r(CT1)).toMatchObject({ note: "NOT_STAFF" });
    await sys.activity.recordInbound(COORD1, sys.clock.now());
    expect(await r(COORD1)).toEqual({ handled: true, caseId: "C-1002", note: "REDISPATCHED" });
    const fresh = (await sys.repo.get("C-1002"))!;
    expect(fresh.facts).toMatchObject({
      evidenceWaivedBy: "Coordinadora Uno",
      previousCaseId: "C-1001",
      plate: "TCA101",
    });
    expect(fresh.workflow).toMatchObject({ phase: "WORKSHOP_SEARCH", dispatchWithoutPhotos: true });
    // CT1 escribió hace un momento (su intento con el botón): ventana abierta, va con botones.
    expect(sentTo(sys, CT1).at(-1)).toMatchObject({
      type: "buttons",
      buttons: [{ id: "WS:1002:Y" }, { id: "WS:1002:N" }],
    });
    expect((sentTo(sys, COORD1).at(-1) as { text: string }).text).toContain("orden #1002");
    expect((sentTo(sys, DRIVER).at(-1) as { text: string }).text).toContain("autorizó tu servicio");
    // Un segundo toque no abre otra orden: el conductor ya tiene una abierta.
    expect(await r(COORD1)).toMatchObject({ caseId: "C-1002", note: "DRIVER_HAS_OPEN_CASE" });
    // Sobre un caso que no se cerró por evidencia, el botón no hace nada.
    expect(
      await sys.router.route(inbound(COORD1, { type: "interactive", replyId: "RDP:1002" }, sys.clock.now())),
    ).toMatchObject({ note: "NOT_CLOSED_FOR_EVIDENCE" });
  });

  it("botones de recursos: VIEW reenvía lo pendiente, OTW agradece, ACK y órdenes desconocidas", async () => {
    const sys = createLocalSystem({ directory: directory(), config: { copilotMode: false } });
    const rec = await newCase(sys);
    await sys.engine.updateFacts(rec.caseId, readyFacts);
    await sys.engine.evaluateDispatch(rec.caseId);
    const r = (id: string, from = CT2) =>
      sys.router.route(inbound(from, { type: "interactive", replyId: id }, sys.clock.now()));
    expect(await r("VIEW:1001")).toMatchObject({ note: "RESENT" });
    expect(sentTo(sys, CT2).at(-1)).toMatchObject({ type: "buttons" });
    expect(await r("ACK:1001")).toMatchObject({ note: "ACK" });
    expect(await r("WS:9999:Y")).toEqual({ handled: true, note: "UNKNOWN_ORDER" });
    expect(await r("CNF:1001:Y")).toMatchObject({ note: "NOT_DRIVER" });
    expect(await r("RAT:1001:3")).toMatchObject({ note: "NOT_DRIVER" });
    expect(await r("ESC:1001:LIST")).toMatchObject({ note: "NO_OPTIONS" });
    // Texto libre de un recurso: se le pide usar los botones.
    expect(
      await sys.router.route(inbound(CT2, { type: "text", text: "qué es esto?" }, sys.clock.now())),
    ).toMatchObject({ note: "FREE_TEXT" });

    // Pasa a aliado: VIEW del aliado reenvía la orden; luego queda asignado y VIEW pide estado.
    await sys.runUntil(sys.clock.now() + 10 * MIN);
    expect(await r("VIEW:1001", AL1)).toMatchObject({ note: "RESENT" });
    expect(await r("VIEW:1001")).toMatchObject({ note: "NOTHING_PENDING" });
    await r("ORD:1001:A", AL1);
    expect(await r("VIEW:1001", AL1)).toMatchObject({ note: "RESENT" });
    expect(await r("OTW:1001", AL1)).toMatchObject({ note: "ON_THE_WAY" });
    expect(await r("WSO:1001:NO")).toMatchObject({ note: "NOT_ASSIGNED_RESOURCE" });
  });

  it("mensajes que van a la conversación con el agente", async () => {
    const sys = createLocalSystem({ directory: directory() });
    expect(
      await sys.router.route(inbound("15559999999", { type: "text", text: "hola" }, sys.clock.now())),
    ).toEqual({
      handled: false,
      phone: "15559999999",
    });
    const rec = await newCase(sys);
    // El conductor del caso nunca se trata como participante, aun si su número quedó indexado.
    await sys.participants.set(DRIVER, rec.caseId);
    expect(
      await sys.router.route(inbound(DRIVER, { type: "text", text: "hola" }, sys.clock.now())),
    ).toMatchObject({ handled: false });
    await sys.participants.set("15550000000", "C-404");
    expect(
      await sys.router.route(inbound("15550000000", { type: "text", text: "x" }, sys.clock.now())),
    ).toMatchObject({ handled: false });
    // Respuesta interactiva sin formato conocido: también al agente.
    expect(
      await sys.router.route(inbound(DRIVER, { type: "interactive", replyId: "otro" }, sys.clock.now())),
    ).toMatchObject({ handled: false });
  });

  it("envíos fallidos o bloqueados no detienen el caso", async () => {
    const sys = createLocalSystem({ directory: directory(), config: { copilotMode: false } });
    const rec = await newCase(sys);
    await sys.engine.updateFacts(rec.caseId, readyFacts);
    let calls = 0;
    sys.channel.send = async () => {
      calls += 1;
      if (calls === 1) throw new Error("red caída");
      return { status: "blocked", reason: "allowlist" };
    };
    expect(await sys.engine.evaluateDispatch(rec.caseId)).toEqual({ outcome: "DISPATCHED" });
    expect(sys.metrics.types()).toContain("SEND_FAILED");
    expect(sys.logger.lines.map((l) => l.msg)).toEqual(
      expect.arrayContaining(["falló el envío", "envío bloqueado"]),
    );
  });

  it("conflicto de versión: reintenta sobre el estado nuevo; tras 3 intentos propaga", async () => {
    const sys = createLocalSystem({ directory: directory() });
    const rec = await newCase(sys);
    const realSave = sys.repo.save.bind(sys.repo);
    let fail = 1;
    sys.repo.save = async (r) => {
      if (fail-- > 0) throw new VersionConflictError(r.caseId);
      return realSave(r);
    };
    await sys.engine.handle(rec.caseId, { type: "CONVERSATION_PROGRESS", status: "IDENTIFICANDO" });
    fail = 1;
    await sys.engine.updateFacts(rec.caseId, (f) => (f.plate = "TCA101"));
    expect((await sys.repo.get(rec.caseId))!.facts.plate).toBe("TCA101");

    sys.repo.save = async (r) => {
      throw new VersionConflictError(r.caseId);
    };
    await expect(sys.engine.handle(rec.caseId, { type: "TIMER" })).rejects.toBeInstanceOf(
      VersionConflictError,
    );
    await expect(sys.engine.updateFacts(rec.caseId, () => {})).rejects.toBeInstanceOf(VersionConflictError);
    sys.repo.save = async () => {
      throw new Error("otro");
    };
    await expect(sys.engine.handle(rec.caseId, { type: "TIMER" })).rejects.toThrow("otro");
    await expect(sys.engine.handle("C-0", { type: "TIMER" })).rejects.toThrow(/no encontrado/);
  });

  it("alertas y llamadas: sin personal y con voz habilitada", async () => {
    const dir = directory();
    dir.listStaff = async () => [];
    const sys = createLocalSystem({ directory: dir, config: { voice: { enabled: true } } });
    const rec = await newCase(sys);
    await sys.engine.handle(rec.caseId, { type: "OPEN_ESCALATION", kind: "DECISION", reason: "OTHER" });
    expect(sys.metrics.types()).toContain("ALERT");
    expect(sys.logger.lines.some((l) => l.msg === "alerta operativa")).toBe(true);

    const voice = createLocalSystem({
      directory: directory(),
      config: { copilotMode: false, voice: { enabled: true } },
    });
    const r2 = await newCase(voice);
    await voice.engine.updateFacts(r2.caseId, readyFacts);
    await voice.engine.evaluateDispatch(r2.caseId);
    await voice.runUntil(voice.clock.now() + 5 * MIN);
    expect(voice.voice.requested.map((c) => c.to)).toEqual([CT1, CT2]);
    expect(voice.metrics.types()).toContain("CALL_REQUESTED");
    // Sin coordinadores registrados, el resumen va a todo el personal.
    await voice.engine.handle(r2.caseId, { type: "CANCEL", reason: "test" });
  });

  it("resumen de cierre cuando no hay coordinadores: va al director", async () => {
    const dir = directory();
    const all = await dir.listStaff();
    dir.listStaff = async () => all.filter((s) => s.role === "DIRECTOR");
    const sys = createLocalSystem({ directory: dir });
    const rec = await newCase(sys);
    await sys.engine.handle(rec.caseId, { type: "CANCEL", reason: "driver" });
    expect(sentTo(sys, "15550100309").at(-1)).toMatchObject({ name: "lorry_resumen_cierre" });
  });
});
