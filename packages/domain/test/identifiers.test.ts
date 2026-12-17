import { describe, expect, it } from "vitest";
import { isStandardPlate, normalizePhone, normalizePlate, redactPhone } from "../src/index.js";

describe("normalizePhone", () => {
  it.each([
    ["3001234567", "573001234567"],
    ["+57 300 123 4567", "573001234567"],
    ["0057-300-123-4567", "573001234567"],
    ["573001234567", "573001234567"],
    ["+1 415 555 0100", "14155550100"],
  ])("%s → %s", (raw, expected) => expect(normalizePhone(raw)).toBe(expected));

  it.each(["", "abc", "12345", "1234567890123456"])("rechaza %j", (raw) =>
    expect(normalizePhone(raw)).toBeNull(),
  );
});

describe("normalizePlate", () => {
  it.each([
    ["abc123", "ABC123"],
    ["ABC-123", "ABC123"],
    [" abc 12d ", "ABC12D"],
    ["R12345", "R12345"],
  ])("%j → %s", (raw, expected) => expect(normalizePlate(raw)).toBe(expected));

  it.each(["", "AB1", "ABCDEFGH"])("rechaza %j", (raw) => expect(normalizePlate(raw)).toBeNull());

  it("reconoce el patrón estándar AAA123", () => {
    expect(isStandardPlate("ABC123")).toBe(true);
    expect(isStandardPlate("ABC12D")).toBe(false);
  });
});

describe("redactPhone", () => {
  it("no expone el número completo y es estable", () => {
    const r = redactPhone("573001234567", "sal");
    expect(r).not.toContain("300123");
    expect(r.endsWith("4567")).toBe(true);
    expect(redactPhone("573001234567", "sal")).toBe(r);
    expect(redactPhone("573001234567", "otra")).not.toBe(r);
  });
});
