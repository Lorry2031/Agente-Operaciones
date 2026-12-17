import type { CaseRecord } from "@lorry/engine";
import { createLocalSystem } from "@lorry/engine";
import { InMemoryDirectory, emptySnapshot } from "@lorry/providers";
import { describe, expect, it } from "vitest";
import {
  MAX_WAIT_SECONDS,
  decideStep,
  registerWaitStep,
  stuckReport,
  waitSecondsFor,
  type WaitRegistry,
} from "../src/index.js";

const T0 = Date.UTC(2026, 11, 17, 13, 0, 0);

function rec(over: Partial<CaseRecord> & { phase?: string } = {}): CaseRecord {
  const { phase = "PRE_DISPATCH", ...rest } = over;
  return {
    caseId: "C-1",
    orderNumber: "1",
    driverPhone: "1555",
    version: 3,
    createdAt: T0,
    updatedAt: T0,
    workflow: { phase } as CaseRecord["workflow"],
    facts: {} as CaseRecord["facts"],
    wakeAt: T0 + 120_000,
    statusHistory: [],
    ...rest,
  };
}

describe("waitSecondsFor", () => {
  it("redondea hacia arriba, mínimo 1 s y máximo un día", () => {
    expect(waitSecondsFor(T0 + 1_500, T0)).toBe(2);
    expect(waitSecondsFor(T0 - 5_000, T0)).toBe(1);
    expect(waitSecondsFor(T0 + 10 * 86_400_000, T0)).toBe(MAX_WAIT_SECONDS);
    expect(waitSecondsFor(null, T0)).toBe(MAX_WAIT_SECONDS);
  });
});

describe("decideStep con el sistema local", () => {
  it("un caso abierto entrega TIMER y devuelve la próxima espera; uno inexistente termina", async () => {
    const sys = createLocalSystem({ directory: new InMemoryDirectory(emptySnapshot()) });
    const { record } = await sys.engine.openCase("15550100001");
    const out = await decideStep(sys, { caseId: record.caseId }, () => sys.clock.now());
    expect(out.done).toBe(false);
    expect(out.waitSeconds).toBeGreaterThan(0);
    expect(await decideStep(sys, { caseId: "C-9999" }, () => sys.clock.now())).toEqual({
      caseId: "C-9999",
      done: true,
      waitSeconds: 0,
    });
  });

  it("un caso cerrado o sin despertar pendiente termina el ciclo", async () => {
    const closed = rec({ phase: "DONE" });
    const deps = { repo: { get: async () => closed }, engine: { handle: async () => ({ record: closed }) } };
    expect((await decideStep(deps as never, { caseId: "C-1" }, () => T0)).done).toBe(true);
    const open = rec();
    const noWake = rec({ wakeAt: null });
    const deps2 = { repo: { get: async () => open }, engine: { handle: async () => ({ record: noWake }) } };
    expect(await decideStep(deps2 as never, { caseId: "C-1" }, () => T0)).toEqual({
      caseId: "C-1",
      done: true,
      waitSeconds: 0,
    });
  });
});

describe("registerWaitStep", () => {
  const run = async (record: CaseRecord | null, waitSeconds: number, registered = true) => {
    const released: string[] = [];
    const saved: Array<{ token: string; waitUntil: number }> = [];
    const repo: WaitRegistry = {
      get: async () => record,
      registerWait: async (_r, token, waitUntil) => {
        saved.push({ token, waitUntil });
        return registered;
      },
    };
    const outcome = await registerWaitStep(
      { repo, release: async (t) => void released.push(t), now: () => T0 },
      { caseId: "C-1", token: "tok", waitSeconds },
    );
    return { outcome, released, saved };
  };

  it("guarda el token cuando el despertar coincide con la espera", async () => {
    const r = await run(rec({ wakeAt: T0 + 120_000 }), 120);
    expect(r).toEqual({
      outcome: "REGISTERED",
      released: [],
      saved: [{ token: "tok", waitUntil: T0 + 120_000 }],
    });
  });

  it("libera de inmediato si el caso terminó, no existe o ya no espera", async () => {
    expect((await run(null, 60)).outcome).toBe("RELEASED_DONE");
    expect((await run(rec({ phase: "DONE" }), 60)).outcome).toBe("RELEASED_DONE");
    expect((await run(rec({ wakeAt: null }), 60)).released).toEqual(["tok"]);
  });

  it("libera si un mensaje adelantó el despertar mientras se decidía", async () => {
    expect((await run(rec({ wakeAt: T0 + 30_000 }), 120)).outcome).toBe("RELEASED_DUE");
    expect((await run(rec({ wakeAt: T0 }), 120)).outcome).toBe("RELEASED_DUE");
  });

  it("libera si el caso cambió entre la lectura y el registro", async () => {
    const r = await run(rec(), 120, false);
    expect(r.outcome).toBe("RELEASED_CHANGED");
    expect(r.released).toEqual(["tok"]);
  });
});

describe("stuckReport", () => {
  it("cuenta abiertos, temporizadores vencidos y casos sin actividad", () => {
    const now = T0 + 7 * 3_600_000;
    const report = stuckReport(
      [
        rec({ caseId: "A", wakeAt: now - 10 * 60_000, updatedAt: now - 60_000 }),
        rec({ caseId: "B", wakeAt: now + 60_000, updatedAt: T0 }),
        rec({ caseId: "C", wakeAt: null, updatedAt: now }),
        rec({ caseId: "D", phase: "DONE", wakeAt: now - 10 * 60_000, updatedAt: T0 }),
      ],
      now,
    );
    expect(report).toEqual({ open: 3, overdue: ["A"], stale: ["B"] });
  });
});
