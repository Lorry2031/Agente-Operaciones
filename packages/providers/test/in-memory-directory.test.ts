import { describe, expect, it } from "vitest";
import { InMemoryDirectory, pickContact, snapshotFromCsv } from "../src/index.js";
import { fixtureFiles } from "./fixtures.js";

const dir = new InMemoryDirectory(snapshotFromCsv(fixtureFiles()).snapshot);

describe("InMemoryDirectory", () => {
  it("identifica cada rol por teléfono", async () => {
    expect(await dir.identifyContact("15550100001")).toMatchObject({
      role: "DRIVER",
      refId: "CON-001",
      clientId: "CLI-001",
    });
    expect(await dir.identifyContact("15550100101")).toMatchObject({ role: "WORKSHOP", refId: "CT-01" });
    expect(await dir.identifyContact("15550100201")).toMatchObject({ role: "ALLY", refId: "AL-001" });
    expect(await dir.identifyContact("15550100301")).toMatchObject({ role: "COORDINATOR", refId: "STF-01" });
    expect(await dir.identifyContact("15550100309")).toMatchObject({ role: "DIRECTOR" });
    expect(await dir.identifyContact("15559999999")).toEqual({ phone: "15559999999", role: "UNKNOWN" });
  });

  it("devuelve vehículo con cliente, o null si no es de la flota", async () => {
    const v = await dir.getVehicle("TCA101");
    expect(v?.client.name).toBe("Transportes del Caribe SAS");
    expect(v?.client.contractActive).toBe(true);
    expect((await dir.getVehicle("VOL301"))?.client.contractActive).toBe(false);
    expect(await dir.getVehicle("XXX999")).toBeNull();
  });

  it("lista solo recursos activos y personal por prioridad", async () => {
    expect((await dir.listActiveWorkshops()).map((w) => w.workshopId)).toEqual(["CT-01", "CT-02"]);
    expect((await dir.listActiveAllies()).map((a) => a.allyId)).toEqual(["AL-001", "AL-002", "AL-003"]);
    expect((await dir.listStaff("COORDINATOR")).map((s) => s.staffId)).toEqual(["STF-01", "STF-02"]);
    expect((await dir.listStaff()).length).toBe(3);
  });

  it("consulta catálogo y servicios", async () => {
    expect((await dir.getCatalogEntries("PINCHAZO")).length).toBe(4);
    expect((await dir.listServices()).map((s) => s.serviceCode)).toContain("CAMBIO_LLANTA");
    expect(await dir.getDriver("CON-003")).toMatchObject({ name: "Luisa Demo" });
    expect(await dir.getDriver("NOPE")).toBeNull();
  });
});

describe("pickContact", () => {
  it("prioriza personal sobre recursos y conductores", () => {
    const p = "1";
    expect(
      pickContact(p, [
        { phone: p, role: "DRIVER" },
        { phone: p, role: "COORDINATOR" },
      ]).role,
    ).toBe("COORDINATOR");
    expect(
      pickContact(p, [
        { phone: p, role: "DRIVER" },
        { phone: p, role: "ALLY" },
      ]).role,
    ).toBe("ALLY");
    expect(pickContact(p, []).role).toBe("UNKNOWN");
  });
});
