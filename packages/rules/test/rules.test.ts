import { describe, expect, it } from "vitest";
import { defaultConfig, parseConfig, type Ally, type CatalogEntry, type Staff } from "@lorry/domain";
import {
  advanceEscalation,
  buildEscalationChain,
  detectRecurrence,
  dispatchReadiness,
  escalationWakeAt,
  isWithinCap,
  rankAllies,
  requiresApproval,
  resolveEscalation,
  startEscalation,
  toComparableTariff,
  triage,
  workshopTariff,
  type ReadinessFacts,
  type TriageFacts,
} from "../src/index.js";

const autonomous = parseConfig({ copilotMode: false });
const tariff = (tariffCop: number, includesVat = true, includesTravel = true) => ({
  tariffCop,
  includesVat,
  includesTravel,
});

describe("tope y tarifa comparable (3.3)", () => {
  const cap = autonomous.approvalCap;

  it("200.000 exacto está dentro del tope; 200.001 lo supera", () => {
    expect(isWithinCap(tariff(200_000), cap)).toBe(true);
    expect(isWithinCap(tariff(200_001), cap)).toBe(false);
    expect(isWithinCap(tariff(199_999), cap)).toBe(true);
  });

  it("suma IVA a una tarifa sin IVA cuando el tope lo incluye", () => {
    expect(toComparableTariff(tariff(170_000, false), cap)).toEqual({
      comparableCop: 202_300,
      adjustments: ["+IVA 19%"],
    });
    expect(isWithinCap(tariff(168_067, false), cap)).toBe(true);
    expect(isWithinCap(tariff(168_068, false), cap)).toBe(false);
  });

  it("quita IVA cuando el tope es sin IVA", () => {
    const noVatCap = { ...cap, capIncludesVat: false };
    expect(toComparableTariff(tariff(238_000, true), noVatCap)).toEqual({
      comparableCop: 200_000,
      adjustments: ["-IVA 19%"],
    });
    expect(toComparableTariff(tariff(150_000, false), noVatCap).adjustments).toEqual([]);
  });

  it("suma desplazamiento estimado solo si el tope lo incluye y la tarifa no", () => {
    const withTravel = { ...cap, defaultTravelCop: 30_000 };
    expect(toComparableTariff(tariff(180_000, true, false), withTravel).comparableCop).toBe(210_000);
    expect(toComparableTariff(tariff(180_000, true, true), withTravel).comparableCop).toBe(180_000);
    expect(
      toComparableTariff(tariff(180_000, true, false), { ...withTravel, capIncludesTravel: false })
        .comparableCop,
    ).toBe(180_000);
    // Sin valor de desplazamiento configurado no se inventa uno.
    expect(toComparableTariff(tariff(180_000, true, false), cap).adjustments).toEqual([]);
  });
});

describe("aprobaciones (tabla 3.3)", () => {
  it("en catálogo, ≤ tope, sin cambio de llanta y sin copiloto: despacho autónomo", () => {
    expect(requiresApproval({ tariff: tariff(200_000), isTireChange: false }, autonomous)).toMatchObject({
      required: false,
      reasons: [],
    });
  });

  it("cambio de llanta siempre requiere aprobación, aun bajo el tope", () => {
    expect(requiresApproval({ tariff: tariff(50_000), isTireChange: true }, autonomous).reasons).toEqual([
      "TIRE_CHANGE",
    ]);
  });

  it("tarifa > tope requiere aprobación", () => {
    expect(requiresApproval({ tariff: tariff(200_001), isTireChange: false }, autonomous).reasons).toEqual([
      "OVER_CAP",
    ]);
  });

  it("modo copiloto (fase 1 por defecto) pide aprobación de todo y acumula motivos", () => {
    const d = requiresApproval({ tariff: tariff(250_000), isTireChange: true }, defaultConfig());
    expect(d.required).toBe(true);
    expect(d.reasons).toEqual(["COPILOT_MODE", "TIRE_CHANGE", "OVER_CAP"]);
  });
});

const baseFacts: TriageFacts = {
  safety: { accident: false, riskToPeople: false, dangerousSite: false },
  humanRequested: false,
  customerUpset: false,
  vehicle: "FOUND_ACTIVE",
  service: "IN_CATALOG",
  tirePhotoConclusive: true,
  overrides: {},
};

describe("triage (filas de escalamiento de la tabla 3.3)", () => {
  it.each([
    [{ safety: { ...baseFacts.safety, accident: true } }, "ESCALATE_URGENT", "ACCIDENT"],
    [{ safety: { ...baseFacts.safety, riskToPeople: true } }, "ESCALATE_URGENT", "RISK_TO_PEOPLE"],
    [{ safety: { ...baseFacts.safety, dangerousSite: true } }, "ESCALATE_URGENT", "DANGEROUS_SITE"],
    [{ humanRequested: true }, "TRANSFER", "HUMAN_REQUESTED"],
    [{ customerUpset: true }, "TRANSFER", "CUSTOMER_UPSET"],
    [{ vehicle: "NOT_FOUND" }, "ESCALATE", "PLATE_NOT_FOUND"],
    [{ vehicle: "NO_CONTRACT" }, "ESCALATE", "NO_ACTIVE_CONTRACT"],
    [{ service: "OUT_OF_CATALOG" }, "ESCALATE", "OUT_OF_CATALOG"],
    [{ tirePhotoConclusive: false }, "ESCALATE", "PHOTO_INCONCLUSIVE"],
  ] as const)("%o → %s %s", (patch, action, reason) => {
    expect(triage({ ...baseFacts, ...patch } as TriageFacts)).toEqual({ action, reason });
  });

  it("todo en regla → continuar; foto aún no evaluada no bloquea", () => {
    expect(triage(baseFacts)).toEqual({ action: "PROCEED" });
    expect(
      triage({ ...baseFacts, tirePhotoConclusive: null, vehicle: "UNKNOWN", service: "UNCLASSIFIED" }),
    ).toEqual({
      action: "PROCEED",
    });
  });

  it("la seguridad va antes que todo lo demás", () => {
    const f: TriageFacts = {
      ...baseFacts,
      safety: { accident: true, riskToPeople: true, dangerousSite: true },
      humanRequested: true,
      vehicle: "NOT_FOUND",
    };
    expect(triage(f)).toEqual({ action: "ESCALATE_URGENT", reason: "ACCIDENT" });
  });

  it("una decisión del coordinador (override) deja continuar pese a la regla", () => {
    const f: TriageFacts = {
      ...baseFacts,
      safety: { accident: true, riskToPeople: true, dangerousSite: true },
      humanRequested: true,
      customerUpset: true,
      vehicle: "NO_CONTRACT",
      service: "OUT_OF_CATALOG",
      tirePhotoConclusive: false,
      overrides: {
        ACCIDENT: true,
        RISK_TO_PEOPLE: true,
        DANGEROUS_SITE: true,
        HUMAN_REQUESTED: true,
        CUSTOMER_UPSET: true,
        NO_ACTIVE_CONTRACT: true,
        OUT_OF_CATALOG: true,
        PHOTO_INCONCLUSIVE: true,
      },
    };
    expect(triage(f)).toEqual({ action: "PROCEED" });
    expect(triage({ ...baseFacts, vehicle: "NOT_FOUND", overrides: { PLATE_NOT_FOUND: true } })).toEqual({
      action: "PROCEED",
    });
  });
});

describe("datos completos antes de despachar (3.2)", () => {
  const complete: ReadinessFacts = {
    vehicle: "FOUND_ACTIVE",
    service: "IN_CATALOG",
    hasLocation: true,
    incidentType: true,
    tirePosition: true,
    hasSpareKnown: true,
    safeLocationKnown: true,
    passengersOrCargoKnown: true,
    hasTirePhoto: true,
    hasPlatePhoto: true,
    evidenceWaived: false,
    overrides: {},
  };
  const cfg = defaultConfig();

  it("listo cuando está todo", () => {
    expect(dispatchReadiness(complete, cfg)).toEqual({
      ready: true,
      missing: [],
      dispatchWithoutPhotos: false,
      onlyPhotosMissing: false,
    });
  });

  it("lista lo que falta en orden: ubicación primero, fotos al final", () => {
    const empty: ReadinessFacts = {
      ...complete,
      vehicle: "UNKNOWN",
      service: "UNCLASSIFIED",
      hasLocation: false,
      incidentType: false,
      tirePosition: false,
      hasSpareKnown: false,
      safeLocationKnown: false,
      passengersOrCargoKnown: false,
      hasTirePhoto: false,
      hasPlatePhoto: false,
    };
    expect(dispatchReadiness(empty, cfg).missing).toEqual([
      "LOCATION",
      "PLATE",
      "INCIDENT_TYPE",
      "TIRE_POSITION",
      "SAFE_LOCATION",
      "HAS_SPARE",
      "PASSENGERS_OR_CARGO",
      "SERVICE",
      "TIRE_PHOTO",
      "PLATE_PHOTO",
    ]);
  });

  it("placa sin contrato o no registrada solo cuenta si el coordinador autorizó", () => {
    expect(dispatchReadiness({ ...complete, vehicle: "NO_CONTRACT" }, cfg).missing).toEqual(["PLATE"]);
    expect(
      dispatchReadiness({ ...complete, vehicle: "NO_CONTRACT", overrides: { NO_ACTIVE_CONTRACT: true } }, cfg)
        .ready,
    ).toBe(true);
    expect(
      dispatchReadiness({ ...complete, vehicle: "NOT_FOUND", overrides: { PLATE_NOT_FOUND: true } }, cfg)
        .ready,
    ).toBe(true);
  });

  it("sin fotos no se despacha, salvo que un coordinador lo autorice", () => {
    const f = { ...complete, hasTirePhoto: false, hasPlatePhoto: true };
    expect(dispatchReadiness(f, cfg)).toEqual({
      ready: false,
      missing: ["TIRE_PHOTO"],
      dispatchWithoutPhotos: false,
      onlyPhotosMissing: true,
    });
    // Si falta algo más, no es solo cuestión de fotos: no corre la espera de evidencia.
    expect(dispatchReadiness({ ...f, hasLocation: false }, cfg).onlyPhotosMissing).toBe(false);
    expect(dispatchReadiness({ ...f, evidenceWaived: true }, cfg)).toEqual({
      ready: true,
      missing: [],
      dispatchWithoutPhotos: true,
      onlyPhotosMissing: false,
    });
    // Con fotos, autorizar no marca nada.
    expect(dispatchReadiness({ ...complete, evidenceWaived: true }, cfg).dispatchWithoutPhotos).toBe(false);
  });

  it("si las fotos no son obligatorias no bloquean", () => {
    const noPhotos = parseConfig({ photos: { requiredBeforeDispatch: false } });
    expect(
      dispatchReadiness({ ...complete, hasTirePhoto: false, hasPlatePhoto: false }, noPhotos).ready,
    ).toBe(true);
  });
});

describe("reincidencia", () => {
  const day = 86_400_000;
  const now = 100 * day;
  const history = [
    { caseId: "C1", plate: "TCA101", tirePosition: "DD1", reportedAt: now - 10 * day },
    { caseId: "C2", plate: "TCA101", reportedAt: now - 31 * day },
    { caseId: "C3", plate: "BUS201", tirePosition: "DD1", reportedAt: now - day },
    { caseId: "C4", plate: "TCA101", tirePosition: "TI2", reportedAt: now - day },
  ];

  it("marca misma placa en la ventana y si es la misma llanta", () => {
    expect(
      detectRecurrence({ caseId: "C9", plate: "TCA101", tirePosition: "DD1" }, history, 30, now),
    ).toEqual({
      recurrence: true,
      sameTire: true,
      relatedCaseIds: ["C1", "C4"],
    });
  });

  it("sin posición no puede ser la misma llanta; fuera de la ventana no cuenta", () => {
    expect(detectRecurrence({ caseId: "C9", plate: "TCA101" }, history, 30, now).sameTire).toBe(false);
    expect(detectRecurrence({ caseId: "C9", plate: "TCA101", tirePosition: "DD1" }, history, 5, now)).toEqual(
      {
        recurrence: true,
        sameTire: false,
        relatedCaseIds: ["C4"],
      },
    );
    expect(detectRecurrence({ caseId: "C1", plate: "VOL301" }, history, 30, now).recurrence).toBe(false);
  });
});

describe("ranking de aliados y tarifa de carros talleres", () => {
  const ally = (allyId: string, active = true): Ally => ({
    allyId,
    name: `Aliado ${allyId}`,
    phone: `+1555${allyId}`,
    location: { lat: 11, lng: -74.8 },
    active,
  });
  const entry = (providerType: "ALLY" | "WORKSHOP", providerId: string, tariffCop: number): CatalogEntry => ({
    serviceCode: "PINCHAZO",
    serviceName: "Pinchazo",
    providerType,
    providerId,
    tariffCop,
    includesVat: true,
    includesTravel: true,
    isTireChange: false,
  });

  it("ordena por tiempo de llegada y luego por tarifa; excluye inactivos, sin catálogo o sin ETA", () => {
    const allies = [ally("A"), ally("B"), ally("C"), ally("D", false), ally("E"), ally("F")];
    const catalog = [
      entry("ALLY", "A", 90_000),
      entry("ALLY", "B", 250_000),
      entry("ALLY", "C", 80_000),
      entry("ALLY", "D", 10_000),
      entry("ALLY", "F", 10_000),
    ];
    const etas = new Map([
      ["A", { etaSeconds: 900, distanceMeters: 8000 }],
      ["B", { etaSeconds: 600, distanceMeters: 5000 }],
      ["C", { etaSeconds: 900, distanceMeters: 9000 }],
      ["D", { etaSeconds: 100, distanceMeters: 100 }],
      ["E", { etaSeconds: 100, distanceMeters: 100 }],
    ]);
    const ranked = rankAllies(allies, catalog, etas, autonomous);
    expect(ranked.map((a) => a.allyId)).toEqual(["B", "C", "A"]);
    expect(ranked[0]!.comparableCop).toBe(250_000);
  });

  it("tarifa específica del carro taller antes que la general (*)", () => {
    const catalog = [entry("WORKSHOP", "*", 0), entry("WORKSHOP", "CT-02", 40_000), entry("ALLY", "A", 1)];
    expect(workshopTariff(catalog, "CT-02")!.tariffCop).toBe(40_000);
    expect(workshopTariff(catalog, "CT-01")!.providerId).toBe("*");
    expect(workshopTariff(catalog)!.providerId).toBe("*");
    expect(workshopTariff([entry("ALLY", "A", 1)])).toBeNull();
  });
});

describe("escalamiento a coordinadores (3.7)", () => {
  const staff: Staff[] = [
    { staffId: "S2", name: "Coord 2", phone: "+2", role: "COORDINATOR", priority: 2, active: true },
    { staffId: "D", name: "Director", phone: "+9", role: "DIRECTOR", priority: 1, active: true },
    { staffId: "S1", name: "Coord 1", phone: "+1", role: "COORDINATOR", priority: 1, active: true },
    { staffId: "S3", name: "Inactivo", phone: "+3", role: "COORDINATOR", priority: 3, active: false },
  ];
  const chain = buildEscalationChain(staff);
  const params = {
    id: "E1",
    kind: "DECISION" as const,
    reason: "OUT_OF_CATALOG" as const,
    options: [{ id: "MAN", kind: "MANUAL" as const, label: "Lo gestiono yo" }],
  };
  const cfg = defaultConfig();

  it("cadena: coordinadores por prioridad y luego el director; sin inactivos", () => {
    expect(chain.map((c) => c.staffId)).toEqual(["S1", "S2", "D"]);
  });

  it("normal: avisa al primero; sin respuesta en 5 min pasa al siguiente y al final vuelve a empezar", () => {
    const start = startEscalation(params, chain, 0);
    expect(start.actions).toEqual([
      { type: "NOTIFY_STAFF", target: chain[0], escalation: start.state, reminder: false },
    ]);
    expect(escalationWakeAt(start.state, cfg)).toBe(300_000);
    expect(advanceEscalation(start.state, 299_999, cfg).actions).toEqual([]);

    const s2 = advanceEscalation(start.state, 300_000, cfg);
    expect(s2.actions[0]).toMatchObject({ type: "NOTIFY_STAFF", target: { staffId: "S2" }, reminder: false });
    const s3 = advanceEscalation(s2.state, 600_000, cfg);
    expect(s3.actions[0]).toMatchObject({ target: { staffId: "D" } });
    const s4 = advanceEscalation(s3.state, 900_000, cfg);
    expect(s4.state).toMatchObject({ index: 0, cycle: 1 });
    expect(s4.actions[0]).toMatchObject({ target: { staffId: "S1" }, reminder: true });
  });

  it("con voz: primero llama al mismo y espera antes de pasar al siguiente", () => {
    const voice = parseConfig({ voice: { enabled: true } });
    const start = startEscalation(params, chain, 0);
    const called = advanceEscalation(start.state, 300_000, voice);
    expect(called.actions).toEqual([{ type: "CALL_STAFF", target: chain[0], escalationId: "E1" }]);
    expect(escalationWakeAt(called.state, voice)).toBe(420_000);
    const next = advanceEscalation(called.state, 420_000, voice);
    expect(next.actions[0]).toMatchObject({ type: "NOTIFY_STAFF", target: { staffId: "S2" } });
  });

  it("urgente: avisa a toda la cadena a la vez", () => {
    const start = startEscalation({ ...params, kind: "URGENT" }, chain, 0);
    expect(start.actions.map((a) => (a.type === "NOTIFY_STAFF" ? a.target.staffId : a.type))).toEqual([
      "S1",
      "S2",
      "D",
    ]);
  });

  it("sin personal activo: alerta, y vuelve a alertar en cada vencimiento", () => {
    const start = startEscalation(params, [], 0);
    expect(start.actions).toEqual([{ type: "NO_STAFF_AVAILABLE", escalationId: "E1" }]);
    const again = advanceEscalation(start.state, 300_000, cfg);
    expect(again.actions).toEqual([{ type: "NO_STAFF_AVAILABLE", escalationId: "E1" }]);
    expect(again.state.stepAt).toBe(300_000);
  });

  it("solo acepta respuestas de la cadena y opciones ofrecidas", () => {
    const { state } = startEscalation(params, chain, 0);
    expect(resolveEscalation(state, "+9", "MAN")).toMatchObject({ ok: true, staff: { staffId: "D" } });
    expect(resolveEscalation(state, "+555", "MAN")).toEqual({ ok: false, error: "NOT_STAFF" });
    expect(resolveEscalation(state, "+1", "XX")).toEqual({ ok: false, error: "UNKNOWN_OPTION" });
  });
});
