import { describe, expect, it } from "vitest";
import {
  CASE_STATUSES,
  CASE_TRANSITIONS,
  InvalidTransitionError,
  canTransition,
  isTerminal,
  transition,
  type CaseStatus,
} from "../src/index.js";

describe("máquina de estados del caso", () => {
  it("recorre el flujo principal completo", () => {
    const happyPath: CaseStatus[] = [
      "NUEVO",
      "IDENTIFICANDO",
      "DIAGNOSTICANDO",
      "APROBACION_PENDIENTE",
      "BUSCANDO_CARRO_TALLER",
      "BUSCANDO_ALIADO",
      "ASIGNADO",
      "EN_CAMINO",
      "EN_SITIO",
      "TERMINADO_SIN_CONFIRMAR",
      "CERRADO",
    ];
    let current = happyPath[0]!;
    for (const next of happyPath.slice(1)) current = transition(current, next);
    expect(current).toBe("CERRADO");
  });

  it("permite despacho sin aprobación (fase 2) desde diagnóstico", () => {
    expect(canTransition("DIAGNOSTICANDO", "BUSCANDO_CARRO_TALLER")).toBe(true);
    // Sin carros talleres que presten el servicio se va directo a aliados.
    expect(canTransition("DIAGNOSTICANDO", "BUSCANDO_ALIADO")).toBe(true);
  });

  it("rechaza saltos inválidos", () => {
    expect(() => transition("NUEVO", "ASIGNADO")).toThrow(InvalidTransitionError);
    expect(() => transition("DIAGNOSTICANDO", "CERRADO")).toThrow(InvalidTransitionError);
    // Sin foto final y confirmación no se cierra: EN_SITIO no va directo a CERRADO.
    expect(canTransition("EN_SITIO", "CERRADO")).toBe(false);
  });

  it("los estados terminales no tienen salida", () => {
    for (const s of ["CERRADO", "CANCELADO"] as const) {
      expect(isTerminal(s)).toBe(true);
      expect(CASE_TRANSITIONS[s].size).toBe(0);
    }
  });

  it("todo estado no terminal puede escalarse y cancelarse (excepto ESCALADO → ESCALADO)", () => {
    for (const s of CASE_STATUSES) {
      if (isTerminal(s)) continue;
      expect(canTransition(s, "CANCELADO")).toBe(true);
      if (s !== "ESCALADO") expect(canTransition(s, "ESCALADO")).toBe(true);
    }
    expect(canTransition("ESCALADO", "ESCALADO")).toBe(false);
  });

  it("el coordinador puede devolver un caso escalado al flujo", () => {
    expect(canTransition("ESCALADO", "BUSCANDO_ALIADO")).toBe(true);
    expect(canTransition("ESCALADO", "CERRADO")).toBe(true);
    expect(canTransition("ESCALADO", "NUEVO")).toBe(false);
  });

  it("el error informa origen y destino", () => {
    try {
      transition("CERRADO", "NUEVO");
    } catch (e) {
      expect(e).toBeInstanceOf(InvalidTransitionError);
      expect((e as InvalidTransitionError).from).toBe("CERRADO");
      expect((e as InvalidTransitionError).to).toBe("NUEVO");
    }
  });
});
