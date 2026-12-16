import { describe, expect, it } from "vitest";
import { HaversineEtaProvider, haversineMeters, nearestByStraightLine } from "../src/index.js";

const BARRANQUILLA = { lat: 10.9639, lng: -74.7964 };
const SANTA_MARTA = { lat: 11.2408, lng: -74.199 };

describe("ETA por línea recta", () => {
  it("calcula distancias razonables (Barranquilla–Santa Marta ≈ 71 km en línea recta)", () => {
    const km = haversineMeters(BARRANQUILLA, SANTA_MARTA) / 1000;
    expect(km).toBeGreaterThan(68);
    expect(km).toBeLessThan(75);
    expect(haversineMeters(BARRANQUILLA, BARRANQUILLA)).toBe(0);
  });

  it("aplica factor de desvío y velocidad", async () => {
    const eta = new HaversineEtaProvider({ avgSpeedKmh: 36, detourFactor: 1 });
    const [r] = await eta.estimate([{ id: "a", point: { lat: 0, lng: 0 } }], { lat: 0, lng: 0.01 });
    expect(r!.source).toBe("haversine");
    expect(r!.durationSeconds).toBeCloseTo(r!.distanceMeters / 10, 0);
  });

  it("pre-filtra los N más cercanos", () => {
    const origins = [
      { id: "lejos", point: SANTA_MARTA },
      { id: "cerca", point: { lat: 10.97, lng: -74.8 } },
      { id: "medio", point: { lat: 11.05, lng: -74.6 } },
    ];
    expect(nearestByStraightLine(origins, BARRANQUILLA, 2).map((o) => o.id)).toEqual(["cerca", "medio"]);
  });
});
