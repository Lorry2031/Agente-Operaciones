import { describe, expect, it } from "vitest";
import { defaultConfig, parseConfig } from "../src/index.js";

describe("configuración operativa", () => {
  it("trae los valores del documento por defecto", () => {
    const c = defaultConfig();
    expect(c.copilotMode).toBe(true);
    expect(c.approvalCap.amountCop).toBe(200_000);
    expect(c.workshopSearch.responseWindowSeconds).toBe(300);
    expect(c.workshopSearch.allyFallbackAfterSeconds).toBe(600);
    expect(c.workshopSearch.maxCallAttempts).toBe(3);
    expect(c.allySearch.confirmTimeoutSeconds).toBe(600);
    expect(c.allySearch.maxAttemptsBeforeEscalation).toBe(2);
    expect(c.followUp.lateArrivalGraceSeconds).toBe(900);
    expect(c.escalation.coordinatorResponseSeconds).toBe(300);
  });

  it("completa una configuración parcial sin perder lo definido", () => {
    const c = parseConfig({ copilotMode: false, workshopSearch: { responseWindowSeconds: 120 } });
    expect(c.copilotMode).toBe(false);
    expect(c.workshopSearch.responseWindowSeconds).toBe(120);
    expect(c.workshopSearch.allyFallbackAfterSeconds).toBe(600);
  });

  it("acepta null/undefined como configuración vacía", () => {
    expect(parseConfig(undefined)).toEqual(defaultConfig());
    expect(parseConfig(null)).toEqual(defaultConfig());
  });

  it("rechaza valores inválidos", () => {
    expect(() => parseConfig({ approvalCap: { amountCop: -1 } })).toThrow();
    expect(() => parseConfig({ workshopSearch: { responseWindowSeconds: 0 } })).toThrow();
  });
});
