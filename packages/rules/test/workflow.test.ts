import { describe, expect, it } from "vitest";
import { parseConfig, type OperationalConfig } from "@lorry/domain";
import {
  computeWakeAt,
  decide,
  initialWorkflowState,
  statusPath,
  type AllyCandidate,
  type MessageIntent,
  type StaffTarget,
  type WorkflowAction,
  type WorkflowEvent,
  type WorkflowResult,
  type WorkflowState,
} from "../src/index.js";

const SEC = 1000;
const MIN = 60 * SEC;

const STAFF: StaffTarget[] = [
  { staffId: "STF-01", name: "Coord Uno", phone: "+15550100301", role: "COORDINATOR" },
  { staffId: "STF-02", name: "Coord Dos", phone: "+15550100302", role: "COORDINATOR" },
  { staffId: "STF-09", name: "Directora", phone: "+15550100309", role: "DIRECTOR" },
];
const [C1, C2, DIR] = STAFF as [StaffTarget, StaffTarget, StaffTarget];

const WS = [
  { workshopId: "CT-01", name: "Carro 1", phone: "+15550100101" },
  { workshopId: "CT-02", name: "Carro 2", phone: "+15550100102" },
];
const [W1, W2] = WS as [(typeof WS)[0], (typeof WS)[0]];

const ally = (n: number, etaSeconds: number, tariffCop: number): AllyCandidate => ({
  allyId: `AL-00${n}`,
  name: `Llantería ${n}`,
  phone: `+1555010020${n}`,
  etaSeconds,
  distanceMeters: etaSeconds * 10,
  tariff: { tariffCop, includesVat: true, includesTravel: true },
  comparableCop: tariffCop,
});
const ALLIES = [ally(1, 900, 90_000), ally(2, 1200, 120_000), ally(3, 1500, 250_000)];
const [A1, A2, A3] = ALLIES as [AllyCandidate, AllyCandidate, AllyCandidate];

const AUTONOMOUS = { copilotMode: false };

function startEvent(patch: Partial<Extract<WorkflowEvent, { type: "START_DISPATCH" }>> = {}): WorkflowEvent {
  return {
    type: "START_DISPATCH",
    serviceCode: "PINCHAZO",
    isTireChange: false,
    dispatchWithoutPhotos: false,
    workshops: WS,
    workshopTariff: { tariffCop: 0, includesVat: true, includesTravel: true },
    allies: ALLIES,
    ...patch,
  };
}

/** Ejecutor de pruebas: aplica eventos con un reloj virtual y verifica el invariante de wakeAt. */
class Sim {
  state: WorkflowState;
  now = 0;
  last!: WorkflowResult;
  readonly all: WorkflowAction[] = [];
  readonly cfg: OperationalConfig;

  constructor(cfg: Record<string, unknown> = AUTONOMOUS, staff: StaffTarget[] = STAFF) {
    this.cfg = parseConfig(cfg);
    this.state = initialWorkflowState({ caseId: "C-1", now: 0, staff });
  }

  at(ms: number, event: WorkflowEvent = { type: "TIMER" }): WorkflowAction[] {
    this.now = ms;
    this.last = decide(this.state, event, { config: this.cfg, now: ms });
    this.state = this.last.state;
    this.all.push(...this.last.actions);
    if (this.state.phase === "DONE") expect(this.last.wakeAt).toBeNull();
    else {
      expect(this.last.wakeAt).not.toBeNull();
      expect(this.last.wakeAt!).toBeGreaterThan(ms);
    }
    return this.last.actions;
  }

  /** Avanza el reloj disparando cada wakeAt hasta `ms`. */
  runUntil(ms: number): WorkflowAction[] {
    const out: WorkflowAction[] = [];
    while (this.last && this.last.wakeAt !== null && this.last.wakeAt <= ms)
      out.push(...this.at(this.last.wakeAt));
    this.now = ms;
    return out;
  }

  start(patch: Parameters<typeof startEvent>[0] = {}, at = 0): WorkflowAction[] {
    return this.at(at, startEvent(patch));
  }

  decide(phone: string, optionId: string, at = this.now): WorkflowAction[] {
    return this.at(at, { type: "STAFF_DECISION", phone, optionId });
  }
}

type Msg = { to: string; intent: MessageIntent };
function msgs(actions: WorkflowAction[], kind?: MessageIntent["kind"]): Msg[] {
  return actions
    .filter((a): a is Extract<WorkflowAction, { type: "MESSAGE" }> => a.type === "MESSAGE")
    .map((a) => ({ to: a.to.kind === "DRIVER" ? "DRIVER" : a.to.phone, intent: a.intent }))
    .filter((m) => !kind || m.intent.kind === kind);
}
const recipients = (actions: WorkflowAction[], kind: MessageIntent["kind"]) =>
  msgs(actions, kind).map((m) => m.to);
const statuses = (actions: WorkflowAction[]) =>
  actions.flatMap((a) => (a.type === "SET_STATUS" ? [a.status] : []));
const calls = (actions: WorkflowAction[]) =>
  actions.flatMap((a) => (a.type === "CALL" ? [`${a.purpose}:${a.to}`] : []));
const has = (actions: WorkflowAction[], type: WorkflowAction["type"]) => actions.some((a) => a.type === type);

/** Lleva el caso hasta EN_ROUTE con el carro taller 1 (ETA 20 min) asignado en el minuto 1. */
function assignedWorkshop(cfg: Record<string, unknown> = AUTONOMOUS): Sim {
  const sim = new Sim(cfg);
  sim.start({ workshops: [W1] });
  sim.at(1 * MIN, { type: "WORKSHOP_REPLY", phone: W1.phone, available: true, etaSeconds: 1200 });
  expect(sim.state.phase).toBe("EN_ROUTE");
  return sim;
}

describe("secuencia de carros talleres (3.5)", () => {
  it("minuto 0: consulta a todos los carros talleres activos y pasa a BUSCANDO_CARRO_TALLER", () => {
    const sim = new Sim();
    const out = sim.start();
    expect(recipients(out, "WORKSHOP_AVAILABILITY_QUERY")).toEqual([W1.phone, W2.phone]);
    expect(statuses(out)).toEqual(["IDENTIFICANDO", "DIAGNOSTICANDO", "BUSCANDO_CARRO_TALLER"]);
    expect(sim.state.phase).toBe("WORKSHOP_SEARCH");
    expect(sim.last.wakeAt).toBe(5 * MIN);
  });

  it("primera confirmación en el minuto 2: espera la ventana de 90 s y asigna al más cercano", () => {
    const sim = new Sim();
    sim.start();
    sim.at(2 * MIN, { type: "WORKSHOP_REPLY", phone: W2.phone, available: true, etaSeconds: 1500 });
    expect(sim.state.phase).toBe("WORKSHOP_SEARCH");
    expect(sim.last.wakeAt).toBe(2 * MIN + 90 * SEC);
    sim.at(2 * MIN + 30 * SEC, { type: "WORKSHOP_REPLY", phone: W1.phone, available: true, etaSeconds: 600 });
    // Ambos respondieron con ETA: no hace falta esperar más.
    expect(sim.state.phase).toBe("EN_ROUTE");
    expect(sim.state.assignment).toMatchObject({ resource: { id: "CT-01" }, etaSeconds: 600 });
    expect(recipients(sim.last.actions, "WORKSHOP_ORDER")).toEqual([W1.phone]);
    expect(recipients(sim.last.actions, "WORKSHOP_NOT_NEEDED")).toEqual([W2.phone]);
    expect(msgs(sim.last.actions, "DRIVER_ASSIGNED")[0]!.intent).toMatchObject({
      resourceName: "Carro 1",
      etaMinutes: 10,
    });
    expect(statuses(sim.last.actions)).toEqual(["ASIGNADO", "EN_CAMINO"]);
  });

  it("ventana de 90 s: a 89,999 s sigue esperando; a los 90 s elige aunque otro no haya respondido", () => {
    const sim = new Sim();
    sim.start();
    sim.at(2 * MIN, { type: "WORKSHOP_REPLY", phone: W2.phone, available: true, etaSeconds: 1500 });
    sim.at(2 * MIN + 89_999);
    expect(sim.state.phase).toBe("WORKSHOP_SEARCH");
    sim.at(2 * MIN + 90 * SEC);
    expect(sim.state.assignment?.resource.id).toBe("CT-02");
    expect(recipients(sim.last.actions, "WORKSHOP_NOT_NEEDED")).toEqual([W1.phone]);
  });

  it("confirmación sin ubicación: pide la ubicación y usa el ETA cuando llega", () => {
    const sim = new Sim();
    sim.start();
    const out = sim.at(1 * MIN, { type: "WORKSHOP_REPLY", phone: W1.phone, available: true });
    expect(recipients(out, "WORKSHOP_LOCATION_REQUEST")).toEqual([W1.phone]);
    sim.at(1 * MIN + 10 * SEC, { type: "WORKSHOP_REPLY", phone: W2.phone, available: false });
    expect(sim.state.phase).toBe("WORKSHOP_SEARCH"); // falta el ETA del confirmado
    const again = sim.at(1 * MIN + 20 * SEC, {
      type: "WORKSHOP_REPLY",
      phone: W1.phone,
      available: true,
      etaSeconds: 700,
    });
    expect(recipients(again, "WORKSHOP_LOCATION_REQUEST")).toEqual([]);
    expect(sim.state.assignment).toMatchObject({ resource: { id: "CT-01" }, etaSeconds: 700 });
  });

  it("ETA desconocido al vencer la ventana: asigna igual y supone el ETA configurado para el seguimiento", () => {
    const sim = new Sim();
    sim.start();
    sim.at(1 * MIN, { type: "WORKSHOP_REPLY", phone: W1.phone, available: true });
    sim.runUntil(1 * MIN + 90 * SEC);
    expect(sim.state.assignment).toMatchObject({
      resource: { id: "CT-01" },
      expectedArrivalAt: 1 * MIN + 90 * SEC + 2700 * SEC,
    });
    expect(msgs(sim.last.actions, "DRIVER_ASSIGNED")[0]!.intent).toMatchObject({ etaMinutes: null });
  });

  it("minuto 5 sin confirmación (sin voz): recordatorio a los carros talleres y aviso al director", () => {
    const sim = new Sim();
    sim.start();
    sim.at(5 * MIN - 1);
    expect(recipients(sim.last.actions, "RESOURCE_REMINDER")).toEqual([]);
    const out = sim.at(5 * MIN);
    expect(recipients(out, "RESOURCE_REMINDER")).toEqual([W1.phone, W2.phone]);
    expect(msgs(out, "DIRECTOR_LOCATE_WORKSHOPS")).toEqual([
      { to: DIR.phone, intent: { kind: "DIRECTOR_LOCATE_WORKSHOPS", minutesWaited: 5, allyAtMinute: 10 } },
    ]);
    expect(calls(out)).toEqual([]);
    expect(sim.last.wakeAt).toBe(10 * MIN);
  });

  it("con voz: llamadas de insistencia a los 5, 6 y 7 min y director al minuto 8", () => {
    const sim = new Sim({ ...AUTONOMOUS, voice: { enabled: true } });
    sim.start();
    sim.at(3 * MIN, { type: "WORKSHOP_REPLY", phone: W2.phone, available: false });
    expect(calls(sim.runUntil(5 * MIN))).toEqual([`WORKSHOP_INSIST:${W1.phone}`]);
    expect(calls(sim.runUntil(6 * MIN))).toEqual([`WORKSHOP_INSIST:${W1.phone}`]);
    expect(calls(sim.runUntil(7 * MIN))).toEqual([`WORKSHOP_INSIST:${W1.phone}`]);
    const at8 = sim.runUntil(8 * MIN);
    expect(recipients(at8, "DIRECTOR_LOCATE_WORKSHOPS")).toEqual([DIR.phone]);
    expect(calls(at8)).toEqual([`DIRECTOR_LOCATE:${DIR.phone}`]);
    expect(sim.state.workshopSearch?.callRounds).toBe(3);
  });

  it("con voz y 0 llamadas configuradas: director directo en el minuto 5", () => {
    const sim = new Sim({ ...AUTONOMOUS, voice: { enabled: true }, workshopSearch: { maxCallAttempts: 0 } });
    sim.start();
    expect(recipients(sim.runUntil(5 * MIN), "DIRECTOR_LOCATE_WORKSHOPS")).toEqual([DIR.phone]);
  });

  it("sin director registrado avisa al primer coordinador; sin personal, alerta", () => {
    const sim = new Sim(AUTONOMOUS, [C1]);
    sim.start();
    expect(recipients(sim.runUntil(5 * MIN), "DIRECTOR_LOCATE_WORKSHOPS")).toEqual([C1.phone]);
    const lonely = new Sim(AUTONOMOUS, []);
    lonely.start();
    expect(has(lonely.runUntil(5 * MIN), "ALERT")).toBe(true);
  });

  it("minuto 10 sin confirmación: libera a los carros talleres y ofrece al aliado más cercano", () => {
    const sim = new Sim();
    sim.start();
    sim.runUntil(10 * MIN - 1);
    expect(sim.state.phase).toBe("WORKSHOP_SEARCH");
    const out = sim.runUntil(10 * MIN);
    expect(recipients(out, "WORKSHOP_NOT_NEEDED")).toEqual([W1.phone, W2.phone]);
    expect(msgs(out, "ALLY_ORDER")).toEqual([
      { to: A1.phone, intent: { kind: "ALLY_ORDER", tariffCop: 90_000 } },
    ]);
    expect(statuses(out)).toEqual(["BUSCANDO_ALIADO"]);
  });

  it("confirmación tardía después del minuto 10: se agradece y se descarta", () => {
    const sim = new Sim();
    sim.start();
    sim.runUntil(10 * MIN);
    const out = sim.at(11 * MIN, {
      type: "WORKSHOP_REPLY",
      phone: W1.phone,
      available: true,
      etaSeconds: 300,
    });
    expect(sim.last.rejected).toBe("LATE");
    expect(recipients(out, "WORKSHOP_NOT_NEEDED")).toEqual([W1.phone]);
    expect(sim.state.phase).toBe("ALLY_SEARCH");
    // Un "no" tardío no genera mensaje.
    expect(msgs(sim.at(11 * MIN + 1, { type: "WORKSHOP_REPLY", phone: W2.phone, available: false }))).toEqual(
      [],
    );
  });

  it("si un carro taller confirma antes del minuto 10, la ventana manda aunque pase el minuto 10", () => {
    const sim = new Sim();
    sim.start();
    sim.at(9 * MIN + 30 * SEC, { type: "WORKSHOP_REPLY", phone: W1.phone, available: true, etaSeconds: 900 });
    sim.runUntil(10 * MIN + 30 * SEC);
    expect(sim.state.phase).toBe("WORKSHOP_SEARCH");
    sim.runUntil(11 * MIN);
    expect(sim.state.assignment?.resource.id).toBe("CT-01");
  });

  it("si todos dicen que no, pasa a aliados de inmediato", () => {
    const sim = new Sim();
    sim.start();
    sim.at(1 * MIN, { type: "WORKSHOP_REPLY", phone: W1.phone, available: false });
    const out = sim.at(2 * MIN, { type: "WORKSHOP_REPLY", phone: W2.phone, available: false });
    expect(recipients(out, "ALLY_ORDER")).toEqual([A1.phone]);
  });

  it("un carro taller que confirmó y luego se retracta queda descartado", () => {
    const sim = new Sim();
    sim.start({ workshops: [W1] });
    sim.at(1 * MIN, { type: "WORKSHOP_REPLY", phone: W1.phone, available: true });
    sim.at(1 * MIN + 30 * SEC, { type: "WORKSHOP_REPLY", phone: W1.phone, available: false });
    expect(sim.state.phase).toBe("ALLY_SEARCH");
  });

  it("si al vencer la ventana ya nadie está confirmado, pasa a aliados", () => {
    const sim = new Sim();
    sim.start();
    sim.at(1 * MIN, { type: "WORKSHOP_REPLY", phone: W1.phone, available: true });
    sim.at(1 * MIN + 10 * SEC, { type: "WORKSHOP_REPLY", phone: W1.phone, available: false });
    sim.runUntil(1 * MIN + 90 * SEC);
    expect(sim.state.phase).toBe("ALLY_SEARCH");
  });

  it("sin carros talleres activos o servicio que no prestan: directo a aliados", () => {
    const none = new Sim();
    expect(recipients(none.start({ workshops: [] }), "ALLY_ORDER")).toEqual([A1.phone]);
    const noTariff = new Sim();
    expect(recipients(noTariff.start({ workshopTariff: null }), "ALLY_ORDER")).toEqual([A1.phone]);
  });

  it("respuestas de números desconocidos se rechazan", () => {
    const sim = new Sim();
    sim.start();
    sim.at(1 * MIN, { type: "WORKSHOP_REPLY", phone: "+1999", available: true });
    expect(sim.last.rejected).toBe("UNKNOWN_SENDER");
    sim.at(2 * MIN, { type: "ALLY_REPLY", phone: "+1999", accepted: true });
    expect(sim.last.rejected).toBe("UNKNOWN_SENDER");
  });

  it("al conductor se le da una actualización cada 5 min mientras se busca", () => {
    const sim = new Sim();
    sim.start();
    sim.at(1 * MIN, { type: "WORKSHOP_REPLY", phone: W1.phone, available: false });
    const updates = msgs(sim.runUntil(10 * MIN), "DRIVER_UPDATE");
    expect(updates.map((u) => u.intent)).toEqual([
      { kind: "DRIVER_UPDATE", stage: "SEARCHING" },
      { kind: "DRIVER_UPDATE", stage: "SEARCHING" },
    ]);
  });
});

describe("aliados (3.5)", () => {
  function inAllies(cfg: Record<string, unknown> = AUTONOMOUS): Sim {
    const sim = new Sim(cfg);
    sim.start({ workshops: [] });
    return sim;
  }

  it("el primero rechaza y el segundo acepta: queda asignado el segundo", () => {
    const sim = inAllies();
    const out = sim.at(1 * MIN, { type: "ALLY_REPLY", phone: A1.phone, accepted: false });
    expect(recipients(out, "ALLY_ORDER")).toEqual([A2.phone]);
    const ok = sim.at(2 * MIN, { type: "ALLY_REPLY", phone: A2.phone, accepted: true });
    expect(sim.state.assignment).toMatchObject({
      resource: { type: "ALLY", id: "AL-002" },
      tariffCop: 120_000,
    });
    expect(msgs(ok, "DRIVER_ASSIGNED")[0]!.intent).toMatchObject({ resourceType: "ALLY", etaMinutes: 20 });
    expect(statuses(ok)).toEqual(["ASIGNADO", "EN_CAMINO"]);
  });

  it("sin respuesta en 10 min: la orden vence y se ofrece al siguiente", () => {
    const sim = inAllies();
    sim.runUntil(10 * MIN - 1);
    expect(sim.state.allyAttempts).toHaveLength(1);
    const out = sim.runUntil(10 * MIN);
    expect(recipients(out, "ORDER_EXPIRED")).toEqual([A1.phone]);
    expect(recipients(out, "ALLY_ORDER")).toEqual([A2.phone]);
  });

  it("aceptación tardía de un aliado ya vencido: se le informa que la orden fue reasignada", () => {
    const sim = inAllies();
    sim.at(1 * MIN, { type: "ALLY_REPLY", phone: A1.phone, accepted: false });
    const out = sim.at(2 * MIN, { type: "ALLY_REPLY", phone: A1.phone, accepted: true });
    expect(sim.last.rejected).toBe("LATE");
    expect(recipients(out, "ORDER_EXPIRED")).toEqual([A1.phone]);
    sim.at(3 * MIN, { type: "ALLY_REPLY", phone: A3.phone, accepted: false });
    expect(sim.last.rejected).toBe("LATE");
    expect(msgs(sim.last.actions)).toEqual([]);
  });

  it("dos rechazos o silencios: escala al coordinador con los aliados restantes", () => {
    const sim = inAllies();
    sim.at(1 * MIN, { type: "ALLY_REPLY", phone: A1.phone, accepted: false });
    const out = sim.runUntil(11 * MIN);
    expect(sim.state.phase).toBe("AWAITING_DECISION");
    expect(sim.state.escalation).toMatchObject({
      kind: "DECISION",
      reason: "ALLIES_EXHAUSTED",
      recommendedOptionId: "A:AL-003",
    });
    expect(sim.state.escalation!.options.map((o) => o.id)).toEqual(["A:AL-003", "MAN"]);
    expect(recipients(out, "STAFF_ESCALATION")).toEqual([C1.phone]);
    expect(msgs(out, "DRIVER_UPDATE").at(-1)!.intent).toEqual({ kind: "DRIVER_UPDATE", stage: "ESCALATED" });
    expect(statuses(out)).toEqual(["ESCALADO"]);

    // El coordinador elige el aliado 3 (supera el tope): su elección es la aprobación.
    const pick = sim.decide(C2.phone, "A:AL-003", 12 * MIN);
    expect(msgs(pick, "STAFF_DECISION_ACK")).toEqual([
      { to: C2.phone, intent: { kind: "STAFF_DECISION_ACK", optionLabel: "Llantería 3" } },
    ]);
    expect(recipients(pick, "ALLY_ORDER")).toEqual([A3.phone]);
    sim.at(13 * MIN, { type: "ALLY_REPLY", phone: A3.phone, accepted: true });
    expect(sim.state.assignment).toMatchObject({ approvedBy: "Coord Dos", resource: { id: "AL-003" } });
  });

  it("tras la intervención del coordinador se reinicia el conteo de rechazos", () => {
    const sim = new Sim(AUTONOMOUS);
    sim.start({ workshops: [], allies: [A1, A2, ally(4, 1600, 80_000), ally(5, 1700, 80_000)] });
    sim.at(1 * MIN, { type: "ALLY_REPLY", phone: A1.phone, accepted: false });
    sim.at(2 * MIN, { type: "ALLY_REPLY", phone: A2.phone, accepted: false });
    sim.decide(C1.phone, "A:AL-004");
    const out = sim.at(3 * MIN, { type: "ALLY_REPLY", phone: "+15550100204", accepted: false });
    expect(recipients(out, "ALLY_ORDER")).toEqual(["+15550100205"]);
  });

  it("aliados agotados: escala sin opciones de aliado", () => {
    const sim = new Sim(AUTONOMOUS);
    sim.start({ workshops: [], allies: [A1] });
    sim.at(1 * MIN, { type: "ALLY_REPLY", phone: A1.phone, accepted: false });
    expect(sim.state.escalation).toMatchObject({ reason: "ALLIES_EXHAUSTED" });
    expect(sim.state.escalation!.options.map((o) => o.id)).toEqual(["MAN", "CLOSE"]);
  });

  it("sin carros talleres ni aliados: escala NO_WORKSHOP_OR_ALLY", () => {
    const sim = new Sim(AUTONOMOUS);
    sim.start({ workshops: [], allies: [] });
    expect(sim.state.escalation).toMatchObject({ reason: "NO_WORKSHOP_OR_ALLY", recommendedOptionId: "MAN" });
  });

  it("aliado más cercano sobre el tope: pide aprobación antes de enviarle la orden", () => {
    const sim = new Sim(AUTONOMOUS);
    const out = sim.start({ workshops: [], allies: [A3, A1] });
    expect(recipients(out, "ALLY_ORDER")).toEqual([]);
    expect(sim.state.escalation).toMatchObject({ kind: "APPROVAL", detail: "OVER_CAP" });
    expect(sim.state.pending).toMatchObject({ resource: { id: "AL-003" }, approvalReasons: ["OVER_CAP"] });
    expect(sim.state.escalation!.options.map((o) => o.id)).toEqual(["A:AL-003", "A:AL-001", "MAN"]);
    expect(statuses(out)).toEqual([
      "IDENTIFICANDO",
      "DIAGNOSTICANDO",
      "BUSCANDO_ALIADO",
      "APROBACION_PENDIENTE",
    ]);
    expect(statuses(out)).not.toContain("BUSCANDO_CARRO_TALLER");
    // El coordinador prefiere la alternativa más barata.
    expect(recipients(sim.decide(C1.phone, "A:AL-001", 1 * MIN), "ALLY_ORDER")).toEqual([A1.phone]);
    expect(sim.state.status).toBe("BUSCANDO_ALIADO");
    expect(sim.state.pending).toBeUndefined();
  });
});

describe("aprobaciones y modo copiloto (3.3)", () => {
  it("copiloto: el carro taller confirmado se propone al coordinador antes de enviar la orden", () => {
    const sim = new Sim({});
    sim.start();
    sim.at(1 * MIN, { type: "WORKSHOP_REPLY", phone: W1.phone, available: true, etaSeconds: 600 });
    const window = sim.runUntil(1 * MIN + 90 * SEC);
    expect(recipients(window, "WORKSHOP_ORDER")).toEqual([]);
    expect(recipients(window, "WORKSHOP_NOT_NEEDED")).toEqual([W2.phone]);
    expect(sim.state.escalation).toMatchObject({
      kind: "APPROVAL",
      reason: "APPROVAL_REQUIRED",
      recommendedOptionId: "W:CT-01",
    });
    expect(statuses(sim.all)).toContain("APROBACION_PENDIENTE");
    const ok = sim.decide(C1.phone, "W:CT-01", 2 * MIN);
    expect(recipients(ok, "WORKSHOP_ORDER")).toEqual([W1.phone]);
    expect(sim.state.assignment).toMatchObject({ approvedBy: "Coord Uno", etaSeconds: 600 });
    expect(statuses(ok)).toEqual(["ASIGNADO", "EN_CAMINO"]);
  });

  it("copiloto: las alternativas incluyen otros carros talleres confirmados y aliados", () => {
    const sim = new Sim({});
    sim.start();
    sim.at(1 * MIN, { type: "WORKSHOP_REPLY", phone: W2.phone, available: true, etaSeconds: 900 });
    sim.at(1 * MIN + 5 * SEC, { type: "WORKSHOP_REPLY", phone: W1.phone, available: true, etaSeconds: 300 });
    expect(sim.state.escalation!.options.map((o) => o.id)).toEqual(["W:CT-01", "W:CT-02", "A:AL-001", "MAN"]);
    expect(sim.state.escalation!.options[0]).toMatchObject({
      costCop: 0,
      etaSeconds: 300,
      label: "Carro taller Carro 1",
    });
    // El coordinador elige el otro carro taller.
    sim.decide(C1.phone, "W:CT-02", 2 * MIN);
    expect(sim.state.assignment?.resource.id).toBe("CT-02");
  });

  it("copiloto: el coordinador puede mandar a un aliado aunque haya un carro taller", () => {
    const sim = new Sim({});
    sim.start({ workshops: [W1] });
    sim.at(1 * MIN, { type: "WORKSHOP_REPLY", phone: W1.phone, available: true, etaSeconds: 300 });
    const out = sim.decide(C1.phone, "A:AL-001", 2 * MIN);
    expect(recipients(out, "ALLY_ORDER")).toEqual([A1.phone]);
    sim.at(3 * MIN, { type: "ALLY_REPLY", phone: A1.phone, accepted: true });
    // El aliado ya venía aprobado; el carro taller se libera.
    expect(sim.state.assignment?.approvedBy).toBe("Coord Uno");
    expect(recipients(sim.last.actions, "WORKSHOP_NOT_NEEDED")).toEqual([W1.phone]);
  });

  it("cambio de llanta requiere aprobación aunque el modo copiloto esté apagado", () => {
    const sim = new Sim(AUTONOMOUS);
    sim.start({ isTireChange: true, workshops: [W1] });
    sim.at(1 * MIN, { type: "WORKSHOP_REPLY", phone: W1.phone, available: true, etaSeconds: 300 });
    expect(sim.state.escalation).toMatchObject({ kind: "APPROVAL", detail: "TIRE_CHANGE" });
  });

  it("solo el personal de la cadena decide, y solo entre las opciones ofrecidas", () => {
    const sim = new Sim({});
    sim.start({ workshops: [W1] });
    sim.at(1 * MIN, { type: "WORKSHOP_REPLY", phone: W1.phone, available: true, etaSeconds: 300 });
    sim.decide(W1.phone, "W:CT-01");
    expect(sim.last.rejected).toBe("NOT_STAFF");
    sim.decide(C1.phone, "A:NOPE");
    expect(sim.last.rejected).toBe("UNKNOWN_OPTION");
    expect(sim.state.phase).toBe("AWAITING_DECISION");
  });

  it("coordinador que no responde → el siguiente → la directora → vuelve a empezar (eval 8)", () => {
    const sim = new Sim({});
    sim.start({ workshops: [W1] });
    const t0 = 1 * MIN;
    sim.at(t0, { type: "WORKSHOP_REPLY", phone: W1.phone, available: true, etaSeconds: 300 });
    expect(recipients(sim.last.actions, "STAFF_ESCALATION")).toEqual([C1.phone]);
    expect(recipients(sim.runUntil(t0 + 5 * MIN), "STAFF_ESCALATION")).toEqual([C2.phone]);
    expect(recipients(sim.runUntil(t0 + 10 * MIN), "STAFF_ESCALATION")).toEqual([DIR.phone]);
    const cycle = sim.runUntil(t0 + 15 * MIN);
    expect(msgs(cycle, "STAFF_ESCALATION")[0]).toMatchObject({ to: C1.phone, intent: { reminder: true } });
    // Mientras tanto el conductor recibe actualizaciones.
    expect(msgs(sim.all, "DRIVER_UPDATE").map((m) => m.intent)).toContainEqual({
      kind: "DRIVER_UPDATE",
      stage: "APPROVAL",
    });
    // La directora responde tarde y se respeta.
    sim.decide(DIR.phone, "W:CT-01", t0 + 16 * MIN);
    expect(sim.state.assignment?.approvedBy).toBe("Directora");
  });

  it("sin personal activo: alerta operativa en lugar de quedar en silencio", () => {
    const sim = new Sim({}, []);
    sim.start({ workshops: [W1] });
    sim.at(1 * MIN, { type: "WORKSHOP_REPLY", phone: W1.phone, available: true, etaSeconds: 300 });
    expect(has(sim.last.actions, "ALERT")).toBe(true);
    expect(has(sim.runUntil(6 * MIN), "ALERT")).toBe(true);
  });

  it("decisión cuando no hay nada pendiente: se le dice al coordinador que ya se resolvió", () => {
    const sim = assignedWorkshop();
    const out = sim.decide(C1.phone, "MAN", 2 * MIN);
    expect(sim.last.rejected).toBe("NO_OPEN_ESCALATION");
    expect(recipients(out, "STAFF_ALREADY_RESOLVED")).toEqual([C1.phone]);
    expect(msgs(sim.decide("+1999", "MAN", 3 * MIN))).toEqual([]);
  });
});

describe("antes del despacho (3.2, 3.3)", () => {
  it("accidente: escala urgente a toda la cadena y retiene el despacho; CONTINUE lo libera", () => {
    const sim = new Sim();
    sim.at(10 * SEC, { type: "CONVERSATION_PROGRESS", status: "IDENTIFICANDO" });
    const out = sim.at(1 * MIN, {
      type: "OPEN_ESCALATION",
      kind: "URGENT",
      reason: "ACCIDENT",
      detail: "choque leve",
    });
    expect(recipients(out, "STAFF_ESCALATION")).toEqual([C1.phone, C2.phone, DIR.phone]);
    expect(sim.state.escalation).toMatchObject({ kind: "URGENT", detail: "choque leve" });
    expect(sim.state.escalation!.options.map((o) => o.id)).toEqual(["CONT", "MAN", "CLOSE"]);
    expect(sim.state.status).toBe("ESCALADO");
    sim.at(1 * MIN + 1, startEvent());
    expect(sim.last.rejected).toBe("NOT_IN_PRE_DISPATCH");

    const cont = sim.decide(C2.phone, "CONT", 2 * MIN);
    expect(sim.state).toMatchObject({
      phase: "PRE_DISPATCH",
      status: "DIAGNOSTICANDO",
      overrides: { ACCIDENT: true },
    });
    expect(recipients(cont, "DRIVER_CONTINUE")).toEqual(["DRIVER"]);
    expect(has(cont, "REEVALUATE")).toBe(true);
    sim.start({}, 3 * MIN);
    expect(sim.state.phase).toBe("WORKSHOP_SEARCH");
  });

  it("placa no registrada: el coordinador decide; mientras tanto el conductor recibe actualizaciones", () => {
    const sim = new Sim();
    sim.at(1 * MIN, { type: "OPEN_ESCALATION", kind: "DECISION", reason: "PLATE_NOT_FOUND", staff: [C2] });
    expect(recipients(sim.last.actions, "STAFF_ESCALATION")).toEqual([C2.phone]);
    expect(msgs(sim.runUntil(6 * MIN), "DRIVER_UPDATE")[0]!.intent).toEqual({
      kind: "DRIVER_UPDATE",
      stage: "ESCALATED",
    });
  });

  it("el conductor pide una persona: se recomienda que el coordinador lo gestione", () => {
    const sim = new Sim();
    sim.at(1 * MIN, { type: "OPEN_ESCALATION", kind: "TRANSFER", reason: "HUMAN_REQUESTED" });
    expect(sim.state.escalation).toMatchObject({ kind: "TRANSFER", recommendedOptionId: "MAN" });
    expect(sim.state.escalation!.options.map((o) => o.id)).toEqual(["MAN", "CONT", "CLOSE"]);
  });

  it("CLOSE antes del despacho cancela el caso y envía el resumen", () => {
    const sim = new Sim();
    sim.at(1 * MIN, { type: "OPEN_ESCALATION", kind: "DECISION", reason: "NO_ACTIVE_CONTRACT" });
    const out = sim.decide(C1.phone, "CLOSE", 2 * MIN);
    expect(sim.state).toMatchObject({ phase: "DONE", status: "CANCELADO" });
    expect(recipients(out, "DRIVER_CANCELLED")).toEqual(["DRIVER"]);
    expect(has(out, "CLOSE_SUMMARY")).toBe(true);
  });

  it("un segundo escalamiento con uno abierto solo avisa (no abre otro)", () => {
    const sim = new Sim();
    sim.at(1 * MIN, { type: "OPEN_ESCALATION", kind: "DECISION", reason: "OUT_OF_CATALOG" });
    const out = sim.at(2 * MIN, { type: "OPEN_ESCALATION", kind: "URGENT", reason: "RISK_TO_PEOPLE" });
    expect(recipients(out, "STAFF_ALERT")).toEqual([C1.phone, C2.phone, DIR.phone]);
    expect(sim.state).toMatchObject({ urgentAlerts: 1, escalation: { reason: "OUT_OF_CATALOG" } });
  });

  it("conversación sin avance: escala tras el tiempo de caso atascado", () => {
    const sim = new Sim();
    sim.at(5 * MIN, { type: "CONVERSATION_PROGRESS" });
    expect(sim.last.wakeAt).toBe(25 * MIN);
    sim.runUntil(25 * MIN);
    expect(sim.state.escalation).toMatchObject({ reason: "OTHER", detail: "Conversación sin avance" });
  });

  it("los estados de la conversación solo avanzan", () => {
    const sim = new Sim();
    sim.at(1 * MIN, { type: "CONVERSATION_PROGRESS", status: "DIAGNOSTICANDO" });
    expect(statuses(sim.last.actions)).toEqual(["IDENTIFICANDO", "DIAGNOSTICANDO"]);
    sim.at(2 * MIN, { type: "CONVERSATION_PROGRESS", status: "IDENTIFICANDO" });
    expect(sim.state.status).toBe("DIAGNOSTICANDO");
  });

  it("sin fotos: recordatorio al minuto 5 y cierre sin evidencia al minuto 10", () => {
    const sim = new Sim();
    sim.at(1 * MIN, { type: "AWAITING_EVIDENCE", since: 1 * MIN });
    // Idempotente: repetir no reinicia el reloj.
    sim.at(3 * MIN, { type: "AWAITING_EVIDENCE", since: 3 * MIN });
    expect(sim.state.evidenceWait).toEqual({ since: 1 * MIN, reminded: false });
    expect(sim.last.wakeAt).toBe(6 * MIN);

    const reminder = sim.runUntil(6 * MIN);
    expect(msgs(reminder, "DRIVER_EVIDENCE_REMINDER")).toEqual([
      { to: "DRIVER", intent: { kind: "DRIVER_EVIDENCE_REMINDER", closeInMinutes: 5 } },
    ]);
    expect(sim.last.wakeAt).toBe(11 * MIN);

    const close = sim.runUntil(11 * MIN);
    expect(msgs(close, "DRIVER_CLOSED_NO_EVIDENCE")).toHaveLength(1);
    expect(statuses(close)).toEqual(["CANCELADO"]);
    expect(has(close, "CLOSE_SUMMARY")).toBe(true);
    expect(sim.state).toMatchObject({ phase: "DONE", closeReason: "NO_EVIDENCE" });
    expect(sim.state.evidenceWait).toBeUndefined();
  });

  it("si llegan las fotos se detiene la espera; si se despacha también", () => {
    const sim = new Sim();
    sim.at(1 * MIN, { type: "AWAITING_EVIDENCE", since: 1 * MIN });
    sim.at(4 * MIN, { type: "EVIDENCE_RECEIVED" });
    expect(sim.state.evidenceWait).toBeUndefined();
    expect(msgs(sim.runUntil(15 * MIN), "DRIVER_EVIDENCE_REMINDER")).toEqual([]);
    expect(sim.state.phase).toBe("PRE_DISPATCH");
    // Sin espera abierta, EVIDENCE_RECEIVED no hace nada.
    expect(sim.at(16 * MIN, { type: "EVIDENCE_RECEIVED" })).toEqual([]);

    const other = new Sim();
    other.at(1 * MIN, { type: "AWAITING_EVIDENCE", since: 1 * MIN });
    other.start({}, 2 * MIN);
    expect(other.state.evidenceWait).toBeUndefined();
    // Ya despachado: una nueva espera se ignora.
    other.at(3 * MIN, { type: "AWAITING_EVIDENCE", since: 3 * MIN });
    expect(other.state.evidenceWait).toBeUndefined();
  });

  it("despacho sin fotos queda marcado", () => {
    const sim = new Sim();
    sim.start({ dispatchWithoutPhotos: true });
    expect(sim.state.dispatchWithoutPhotos).toBe(true);
  });
});

describe("escalamientos durante el despacho y gestión humana", () => {
  it("urgencia o pedido de persona con el despacho en marcha: aviso a toda la cadena sin detener nada", () => {
    const sim = new Sim();
    sim.start();
    const out = sim.at(1 * MIN, { type: "OPEN_ESCALATION", kind: "URGENT", reason: "ACCIDENT" });
    expect(recipients(out, "STAFF_ALERT")).toEqual([C1.phone, C2.phone, DIR.phone]);
    expect(sim.state.phase).toBe("WORKSHOP_SEARCH");
    sim.at(2 * MIN, {
      type: "OPEN_ESCALATION",
      kind: "TRANSFER",
      reason: "CUSTOMER_UPSET",
      detail: "molesto",
    });
    expect(sim.state.urgentAlerts).toBe(1);
    expect(msgs(sim.last.actions, "STAFF_ALERT")[0]!.intent).toEqual({
      kind: "STAFF_ALERT",
      reason: "CUSTOMER_UPSET",
      detail: "molesto",
    });
    const lonely = new Sim(AUTONOMOUS, []);
    lonely.start();
    expect(
      has(lonely.at(1 * MIN, { type: "OPEN_ESCALATION", kind: "URGENT", reason: "ACCIDENT" }), "ALERT"),
    ).toBe(true);
  });

  it("MANUAL: el coordinador toma el caso; se retiran órdenes y se le pregunta cada 30 min", () => {
    const sim = new Sim(AUTONOMOUS);
    sim.start({ workshops: [W1], allies: [A3] });
    sim.at(1 * MIN, { type: "WORKSHOP_REPLY", phone: W1.phone, available: false });
    expect(sim.state.escalation?.kind).toBe("APPROVAL"); // A3 supera el tope
    const out = sim.decide(C1.phone, "MAN", 2 * MIN);
    expect(sim.state).toMatchObject({
      phase: "HUMAN_OWNED",
      status: "ESCALADO",
      humanOwner: { staffId: "STF-01" },
    });
    expect(msgs(out, "DRIVER_HUMAN_HANDLING")[0]!.intent).toEqual({
      kind: "DRIVER_HUMAN_HANDLING",
      staffName: "Coord Uno",
    });
    expect(sim.last.wakeAt).toBe(32 * MIN);

    const check = sim.runUntil(32 * MIN);
    expect(msgs(check, "STAFF_ESCALATION")[0]).toMatchObject({ to: C1.phone, intent: { reminder: true } });
    sim.decide(C1.phone, "WORK", 40 * MIN);
    expect(sim.last.wakeAt).toBe(70 * MIN);
    // Cualquiera de la cadena puede cerrar.
    const closed = sim.decide(C2.phone, "CLOSE", 45 * MIN);
    expect(sim.state).toMatchObject({ phase: "DONE", status: "CERRADO", closedBy: "STAFF" });
    expect(recipients(closed, "DRIVER_CLOSED")).toEqual(["DRIVER"]);
    expect(has(closed, "CLOSE_SUMMARY")).toBe(true);
  });

  it("MANUAL con una orden de aliado en curso la retira", () => {
    const sim = new Sim(AUTONOMOUS);
    sim.start({ workshops: [], allies: [A1] });
    sim.runUntil(5 * MIN);
    sim.at(5 * MIN, { type: "OPEN_ESCALATION", kind: "DECISION", reason: "OTHER" });
    expect(sim.state.phase).toBe("ALLY_SEARCH");
    // Llega a la cadena de escalamiento por rechazo y el coordinador toma el caso.
    sim.at(6 * MIN, { type: "ALLY_REPLY", phone: A1.phone, accepted: false });
    sim.decide(C1.phone, "MAN", 7 * MIN);
    expect(sim.state.allyAttempts[0]!.outcome).toBe("REJECTED");
  });

  it("la decisión MANUAL con un aliado ofrecido le avisa que la orden fue retirada", () => {
    const sim = new Sim(AUTONOMOUS);
    sim.start({ workshops: [], allies: [A1, A2] });
    sim.at(1 * MIN, { type: "OPEN_ESCALATION", kind: "DECISION", reason: "OTHER" }); // aviso, no bloquea
    // Simula una escalada que llega con oferta abierta: tardanza del aliado provoca escalamiento por strikes.
    sim.at(2 * MIN, { type: "ALLY_REPLY", phone: A1.phone, accepted: false });
    expect(recipients(sim.last.actions, "ALLY_ORDER")).toEqual([A2.phone]);
    sim.at(3 * MIN, { type: "CANCEL", reason: "DRIVER_RESOLVED" });
    expect(recipients(sim.last.actions, "ORDER_EXPIRED")).toEqual([A2.phone]);
    expect(sim.state.allyAttempts[1]!.outcome).toBe("WITHDRAWN");
  });
});

describe("seguimiento y cierre (3.6)", () => {
  it("retraso: a ETA + 15 min consulta al recurso y avisa al conductor; 15 min después escala", () => {
    const sim = assignedWorkshop();
    const expected = 1 * MIN + 20 * MIN;
    expect(sim.last.wakeAt).toBe(expected + 15 * MIN);
    const late = sim.runUntil(expected + 15 * MIN);
    expect(recipients(late, "RESOURCE_STATUS_QUERY")).toEqual([W1.phone]);
    expect(recipients(late, "DRIVER_DELAY")).toEqual(["DRIVER"]);
    const esc = sim.runUntil(expected + 30 * MIN);
    expect(sim.state.escalation).toMatchObject({ reason: "LATE_ARRIVAL" });
    expect(sim.state.escalation!.options.map((o) => o.id)).toEqual(["WAIT", "REAS", "MAN"]);
    expect(recipients(esc, "STAFF_ESCALATION")).toEqual([C1.phone]);
    // Con recurso asignado no se mandan actualizaciones de búsqueda al conductor.
    expect(msgs(sim.runUntil(expected + 40 * MIN), "DRIVER_UPDATE")).toEqual([]);
  });

  it("WAIT: se da otro margen completo antes de volver a consultar", () => {
    const sim = assignedWorkshop();
    sim.runUntil(51 * MIN);
    const t = 52 * MIN;
    sim.decide(C1.phone, "WAIT", t);
    expect(sim.state).toMatchObject({ phase: "EN_ROUTE", status: "EN_CAMINO" });
    expect(sim.last.wakeAt).toBe(t + 15 * MIN);
  });

  it("REASSIGN: cancela al recurso y busca aliado excluyendo los ya usados", () => {
    const sim = new Sim(AUTONOMOUS);
    sim.start({ workshops: [] });
    sim.at(1 * MIN, { type: "ALLY_REPLY", phone: A1.phone, accepted: true });
    sim.runUntil(1 * MIN + 15 * MIN + 30 * MIN);
    expect(sim.state.escalation?.reason).toBe("LATE_ARRIVAL");
    const out = sim.decide(C1.phone, "REAS");
    expect(recipients(out, "RESOURCE_CASE_CANCELLED")).toEqual([A1.phone]);
    expect(recipients(out, "DRIVER_REASSIGNING")).toEqual(["DRIVER"]);
    expect(recipients(out, "ALLY_ORDER")).toEqual([A2.phone]);
    expect(sim.state).toMatchObject({
      reassignments: 1,
      assignmentHistory: [{ resource: { id: "AL-001" } }],
    });
  });

  it("el recurso llega mientras se escalaba el retraso: se cierra el escalamiento", () => {
    const sim = assignedWorkshop();
    sim.runUntil(51 * MIN);
    sim.at(52 * MIN, { type: "RESOURCE_ARRIVED", phone: W1.phone });
    expect(sim.state).toMatchObject({ phase: "ON_SITE", status: "EN_SITIO" });
    expect(sim.state.escalation).toBeUndefined();
    expect(recipients(sim.last.actions, "DRIVER_RESOURCE_ARRIVED")).toEqual(["DRIVER"]);
  });

  it("camino feliz: llega, foto final, el conductor confirma, califica y sale el resumen", () => {
    const sim = assignedWorkshop();
    sim.at(10 * MIN, { type: "WORKSHOP_ORDER_REPLY", phone: W1.phone, accepted: true });
    expect(sim.last.rejected).toBeUndefined();
    sim.at(20 * MIN, { type: "RESOURCE_ARRIVED", phone: W1.phone });
    sim.at(21 * MIN, { type: "RESOURCE_ARRIVED", phone: W1.phone }); // repetido: sin efecto
    expect(sim.last.actions.filter((a) => a.type !== "LOG")).toEqual([]);
    const photo = sim.at(40 * MIN, { type: "FINAL_PHOTO", phone: W1.phone });
    expect(statuses(photo)).toEqual(["TERMINADO_SIN_CONFIRMAR"]);
    expect(msgs(photo, "DRIVER_CONFIRM_ROLLING")[0]!.intent).toEqual({
      kind: "DRIVER_CONFIRM_ROLLING",
      reminder: false,
    });
    const close = sim.at(42 * MIN, { type: "DRIVER_CONFIRMATION", rolling: true });
    expect(sim.state).toMatchObject({
      phase: "AWAITING_RATING",
      status: "CERRADO",
      closedBy: "DRIVER",
      finalPhotoMissing: false,
    });
    expect(recipients(close, "RESOURCE_CASE_CLOSED")).toEqual([W1.phone]);
    expect(recipients(close, "DRIVER_RATING_REQUEST")).toEqual(["DRIVER"]);
    sim.at(43 * MIN, { type: "DRIVER_RATING", rating: 0 });
    expect(sim.last.rejected).toBe("INVALID_RATING");
    const rated = sim.at(44 * MIN, { type: "DRIVER_RATING", rating: 5 });
    expect(sim.state).toMatchObject({ phase: "DONE", rating: 5 });
    expect(has(rated, "CLOSE_SUMMARY")).toBe(true);
  });

  it("foto final sin aviso de llegada: se asume en sitio", () => {
    const sim = assignedWorkshop();
    const out = sim.at(30 * MIN, { type: "FINAL_PHOTO", phone: W1.phone });
    expect(statuses(out)).toEqual(["EN_SITIO", "TERMINADO_SIN_CONFIRMAR"]);
    expect(recipients(out, "DRIVER_RESOURCE_ARRIVED")).toEqual([]);
  });

  it("sin foto final: recordatorio al recurso a los 30 min y a los 60 se le pregunta al conductor", () => {
    const sim = assignedWorkshop();
    sim.at(20 * MIN, { type: "RESOURCE_ARRIVED", phone: W1.phone });
    expect(recipients(sim.runUntil(50 * MIN), "RESOURCE_FINAL_PHOTO_REMINDER")).toEqual([W1.phone]);
    const ask = sim.runUntil(80 * MIN);
    expect(recipients(ask, "DRIVER_CONFIRM_ROLLING")).toEqual(["DRIVER"]);
    expect(sim.state).toMatchObject({ phase: "AWAITING_CONFIRMATION", finalPhotoMissing: true });
  });

  it("el conductor confirma estando el recurso en sitio, sin foto: se cierra igual", () => {
    const sim = assignedWorkshop();
    sim.at(20 * MIN, { type: "RESOURCE_ARRIVED", phone: W1.phone });
    sim.at(25 * MIN, { type: "DRIVER_CONFIRMATION", rolling: true });
    expect(sim.state.status).toBe("CERRADO");
    // Sin calificación: el resumen sale a los 15 min.
    expect(has(sim.runUntil(40 * MIN), "CLOSE_SUMMARY")).toBe(true);
    expect(sim.state.phase).toBe("DONE");
  });

  it("sin confirmación del conductor: 2 recordatorios cada 30 min y luego escala para cierre manual", () => {
    const sim = assignedWorkshop();
    const t = 30 * MIN;
    sim.at(t, { type: "FINAL_PHOTO", phone: W1.phone });
    expect(msgs(sim.runUntil(t + 30 * MIN), "DRIVER_CONFIRM_ROLLING")[0]!.intent).toMatchObject({
      reminder: true,
    });
    expect(recipients(sim.runUntil(t + 60 * MIN), "DRIVER_CONFIRM_ROLLING")).toEqual(["DRIVER"]);
    sim.runUntil(t + 90 * MIN);
    expect(sim.state.escalation).toMatchObject({
      reason: "NO_CLOSE_CONFIRMATION",
      recommendedOptionId: "CLOSE",
    });
    // El conductor confirma mientras se escalaba: se cierra normal.
    sim.at(t + 91 * MIN, { type: "DRIVER_CONFIRMATION", rolling: true });
    expect(sim.state).toMatchObject({ phase: "AWAITING_RATING", closedBy: "DRIVER" });
    expect(sim.state.escalation).toBeUndefined();
  });

  it("cierre manual por el coordinador cuando el conductor no confirma", () => {
    const sim = assignedWorkshop();
    sim.at(30 * MIN, { type: "FINAL_PHOTO", phone: W1.phone });
    sim.runUntil(120 * MIN);
    const out = sim.decide(C1.phone, "CLOSE", 121 * MIN);
    expect(sim.state).toMatchObject({ phase: "DONE", status: "CERRADO", closedBy: "STAFF" });
    expect(recipients(out, "RESOURCE_CASE_CLOSED")).toEqual([W1.phone]);
  });

  it("el conductor dice que el vehículo no rueda: vuelve a EN_SITIO y se avisa al recurso y a la cadena", () => {
    const sim = assignedWorkshop();
    sim.at(30 * MIN, { type: "FINAL_PHOTO", phone: W1.phone });
    const out = sim.at(31 * MIN, { type: "DRIVER_CONFIRMATION", rolling: false });
    expect(sim.state).toMatchObject({ phase: "ON_SITE", status: "EN_SITIO" });
    expect(recipients(out, "RESOURCE_DRIVER_NOT_ROLLING")).toEqual([W1.phone]);
    expect(recipients(out, "STAFF_ALERT")).toHaveLength(3);
    expect(recipients(out, "DRIVER_NOT_ROLLING_ACK")).toEqual(["DRIVER"]);
    expect(recipients(out, "DRIVER_RESOURCE_ARRIVED")).toEqual([]);
  });

  it("en gestión humana con recurso asignado, el conductor puede confirmar o reportar falla", () => {
    const sim = assignedWorkshop();
    sim.runUntil(51 * MIN);
    sim.decide(C1.phone, "MAN", 52 * MIN);
    expect(sim.state.assignment).toBeDefined();
    expect(recipients(sim.last.actions, "WORKSHOP_NOT_NEEDED")).toEqual([]);
    sim.at(53 * MIN, { type: "RESOURCE_ARRIVED", phone: W1.phone });
    expect(sim.last.rejected).toBe("UNEXPECTED_IN_PHASE");
    sim.at(54 * MIN, { type: "DRIVER_CONFIRMATION", rolling: false });
    expect(sim.state.phase).toBe("HUMAN_OWNED");
    sim.at(55 * MIN, { type: "DRIVER_CONFIRMATION", rolling: true });
    expect(sim.state.phase).toBe("AWAITING_RATING");
  });

  it("el carro taller asignado se cae: se busca aliado sin escalar", () => {
    const sim = assignedWorkshop();
    const out = sim.at(5 * MIN, { type: "WORKSHOP_ORDER_REPLY", phone: W1.phone, accepted: false });
    expect(recipients(out, "RESOURCE_CASE_CANCELLED")).toEqual([]);
    expect(recipients(out, "ALLY_ORDER")).toEqual([A1.phone]);
    expect(statuses(out)).toEqual(["BUSCANDO_ALIADO"]);
    sim.at(6 * MIN, { type: "WORKSHOP_ORDER_REPLY", phone: W1.phone, accepted: false });
    expect(sim.last.rejected).toBe("NOT_ASSIGNED_RESOURCE");
    sim.at(7 * MIN, { type: "WORKSHOP_REPLY", phone: W1.phone, available: true });
    expect(sim.last.rejected).toBe("LATE");
  });

  it("respuestas del recurso fuera de lugar se rechazan", () => {
    const sim = assignedWorkshop();
    sim.at(2 * MIN, { type: "RESOURCE_ARRIVED", phone: W2.phone });
    expect(sim.last.rejected).toBe("NOT_ASSIGNED_RESOURCE");
    sim.at(3 * MIN, { type: "WORKSHOP_REPLY", phone: W1.phone, available: true });
    expect(sim.last.rejected).toBe("ALREADY_ASSIGNED");
    sim.at(4 * MIN, { type: "DRIVER_CONFIRMATION", rolling: true });
    expect(sim.last.rejected).toBe("UNEXPECTED_IN_PHASE");
    sim.at(5 * MIN, { type: "DRIVER_RATING", rating: 4 });
    expect(sim.last.rejected).toBe("UNEXPECTED_IN_PHASE");
    sim.at(30 * MIN, { type: "FINAL_PHOTO", phone: W1.phone });
    sim.at(31 * MIN, { type: "WORKSHOP_ORDER_REPLY", phone: W1.phone, accepted: false });
    expect(sim.last.rejected).toBe("UNEXPECTED_IN_PHASE");
    sim.at(32 * MIN, { type: "FINAL_PHOTO", phone: W1.phone });
    expect(sim.last.rejected).toBe("UNEXPECTED_IN_PHASE");

    const ally = new Sim(AUTONOMOUS);
    ally.start({ workshops: [] });
    ally.at(1 * MIN, { type: "ALLY_REPLY", phone: A1.phone, accepted: true });
    ally.at(2 * MIN, { type: "ALLY_REPLY", phone: A1.phone, accepted: true });
    expect(ally.last.rejected).toBe("ALREADY_ASSIGNED");
  });

  it("cancelación: avisa al recurso asignado y cierra con resumen; nada más se procesa después", () => {
    const sim = assignedWorkshop();
    const out = sim.at(5 * MIN, { type: "CANCEL", reason: "DRIVER_CANCELLED" });
    expect(recipients(out, "RESOURCE_CASE_CANCELLED")).toEqual([W1.phone]);
    expect(sim.state).toMatchObject({ phase: "DONE", status: "CANCELADO" });
    sim.at(6 * MIN, { type: "DRIVER_CONFIRMATION", rolling: true });
    expect(sim.last.rejected).toBe("CASE_DONE");
    sim.at(7 * MIN);
    expect(sim.last.actions).toEqual([]);
    sim.at(8 * MIN, { type: "OPEN_ESCALATION", kind: "URGENT", reason: "ACCIDENT" });
    expect(sim.last.rejected).toBe("CASE_DONE");
  });

  it("cancelar durante la búsqueda libera a los carros talleres; no se cancela un caso ya cerrado", () => {
    const sim = new Sim();
    sim.start();
    expect(recipients(sim.at(1 * MIN, { type: "CANCEL", reason: "x" }), "WORKSHOP_NOT_NEEDED")).toEqual([
      W1.phone,
      W2.phone,
    ]);
    const closed = assignedWorkshop();
    closed.at(30 * MIN, { type: "FINAL_PHOTO", phone: W1.phone });
    closed.at(31 * MIN, { type: "DRIVER_CONFIRMATION", rolling: true });
    closed.at(32 * MIN, { type: "CANCEL", reason: "x" });
    expect(closed.last.rejected).toBe("ALREADY_CLOSED");
    closed.at(33 * MIN, { type: "OPEN_ESCALATION", kind: "DECISION", reason: "OTHER" });
    expect(closed.last.rejected).toBe("CASE_CLOSED");
  });

  it("un temporizador atrasado dispara en orden todo lo vencido (minuto 5 y minuto 10 juntos)", () => {
    const sim = new Sim();
    sim.start();
    const out = sim.at(12 * MIN);
    expect(recipients(out, "RESOURCE_REMINDER")).toEqual([W1.phone, W2.phone]);
    expect(recipients(out, "ALLY_ORDER")).toEqual([A1.phone]);
    // Un mensaje que llega antes de que corra el TIMER ve el estado ya actualizado.
    const late = new Sim();
    late.start();
    late.at(10 * MIN + 1, { type: "WORKSHOP_REPLY", phone: W1.phone, available: true, etaSeconds: 60 });
    expect(late.last.rejected).toBe("LATE");
  });
});

describe("casos borde", () => {
  it("con voz, el coordinador que no responde recibe una llamada antes de pasar al siguiente", () => {
    const sim = new Sim({ voice: { enabled: true } });
    sim.start({ workshops: [W1] });
    sim.at(1 * MIN, { type: "WORKSHOP_REPLY", phone: W1.phone, available: true, etaSeconds: 300 });
    expect(calls(sim.runUntil(6 * MIN))).toEqual([`STAFF_ESCALATION:${C1.phone}`]);
    expect(recipients(sim.runUntil(8 * MIN), "STAFF_ESCALATION")).toEqual([C2.phone]);
  });

  it("copiloto con carros talleres sin ETA: se ordenan por quién respondió primero y la opción no trae ETA", () => {
    const sim = new Sim({});
    sim.start();
    sim.at(1 * MIN, { type: "WORKSHOP_REPLY", phone: W2.phone, available: true });
    sim.at(1 * MIN + 1, { type: "WORKSHOP_REPLY", phone: W2.phone, available: true }); // repetido: no vuelve a pedir ubicación
    expect(recipients(sim.last.actions, "WORKSHOP_LOCATION_REQUEST")).toEqual([]);
    sim.at(1 * MIN + 10 * SEC, { type: "WORKSHOP_REPLY", phone: W1.phone, available: true });
    sim.runUntil(3 * MIN);
    const [first, second] = sim.state.escalation!.options;
    expect(first).toMatchObject({ id: "W:CT-02" });
    expect(first).not.toHaveProperty("etaSeconds");
    expect(second).toMatchObject({ id: "W:CT-01" });
    expect(sim.state.pending).not.toHaveProperty("etaSeconds");
  });

  it("entre un carro taller con ETA y otro sin ETA se prefiere el que tiene ETA", () => {
    for (const order of [
      [W2, W1],
      [W1, W2],
    ] as const) {
      const sim = new Sim();
      sim.start();
      sim.at(1 * MIN, {
        type: "WORKSHOP_REPLY",
        phone: order[0].phone,
        available: true,
        ...(order[0] === W1 ? { etaSeconds: 900 } : {}),
      });
      sim.at(1 * MIN + 1, {
        type: "WORKSHOP_REPLY",
        phone: order[1].phone,
        available: true,
        ...(order[1] === W1 ? { etaSeconds: 900 } : {}),
      });
      sim.runUntil(3 * MIN);
      expect(sim.state.assignment?.resource.id).toBe("CT-01");
    }
  });

  it("nombres largos se recortan para caber en una fila de lista de WhatsApp", () => {
    const sim = new Sim(AUTONOMOUS);
    const long = { ...A3, name: "Llantería y Montallantas El Gran Camionero" };
    sim.start({ workshops: [], allies: [long] });
    expect(sim.state.escalation!.options[0]!.label).toBe("Llantería y Montallanta…");
    expect(sim.state.escalation!.options[0]!.label.length).toBe(24);
  });

  it("START_DISPATCH puede traer la cadena de personal actualizada", () => {
    const sim = new Sim({}, []);
    sim.start({ workshops: [W1], staff: [C2] });
    sim.at(1 * MIN, { type: "WORKSHOP_REPLY", phone: W1.phone, available: true, etaSeconds: 300 });
    expect(recipients(sim.last.actions, "STAFF_ESCALATION")).toEqual([C2.phone]);
  });

  it("el carro taller asignado se cae mientras se escalaba su retraso: reasigna", () => {
    const sim = assignedWorkshop();
    sim.runUntil(51 * MIN);
    expect(sim.state.phase).toBe("AWAITING_DECISION");
    sim.at(52 * MIN, { type: "WORKSHOP_ORDER_REPLY", phone: W1.phone, accepted: false });
    expect(sim.state.phase).toBe("ALLY_SEARCH");
    expect(sim.state.escalation).toBeUndefined();
  });

  it("foto final mientras se escalaba el retraso: cierra el escalamiento y pide confirmación", () => {
    const sim = assignedWorkshop();
    sim.runUntil(51 * MIN);
    sim.at(52 * MIN, { type: "FINAL_PHOTO", phone: W1.phone });
    expect(sim.state).toMatchObject({ phase: "AWAITING_CONFIRMATION", status: "TERMINADO_SIN_CONFIRMAR" });
  });
});

describe("utilidades", () => {
  it("statusPath encuentra el camino válido más corto y falla si no existe", () => {
    expect(statusPath("NUEVO", "BUSCANDO_ALIADO")).toEqual([
      "IDENTIFICANDO",
      "DIAGNOSTICANDO",
      "BUSCANDO_ALIADO",
    ]);
    expect(statusPath("EN_CAMINO", "TERMINADO_SIN_CONFIRMAR")).toEqual([
      "EN_SITIO",
      "TERMINADO_SIN_CONFIRMAR",
    ]);
    expect(statusPath("EN_SITIO", "CERRADO")).toEqual(["TERMINADO_SIN_CONFIRMAR", "CERRADO"]);
    expect(statusPath("CERRADO", "CERRADO")).toEqual([]);
    expect(() => statusPath("CERRADO", "NUEVO")).toThrow(/Sin camino/);
  });

  it("computeWakeAt es null solo cuando terminó", () => {
    const cfg = parseConfig({});
    const s = initialWorkflowState({ caseId: "C", now: 0, staff: [] });
    expect(computeWakeAt(s, cfg)).toBe(20 * MIN);
    expect(computeWakeAt({ ...s, phase: "DONE" }, cfg)).toBeNull();
  });
});
