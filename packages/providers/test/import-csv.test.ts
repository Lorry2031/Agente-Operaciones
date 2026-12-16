import { describe, expect, it } from "vitest";
import {
  detectDelimiter,
  importCsv,
  parseBool,
  parseCop,
  parseDecimal,
  parseTires,
  snapshotFromCsv,
} from "../src/index.js";
import { fixtureFiles } from "./fixtures.js";

describe("importCsv con los archivos de ejemplo", () => {
  it("importa todas las entidades sin errores", () => {
    const { results, snapshot } = snapshotFromCsv(fixtureFiles());
    for (const r of results) expect(r.errors, `${r.kind}: ${JSON.stringify(r.errors)}`).toEqual([]);
    expect(snapshot.clients).toHaveLength(3);
    expect(snapshot.vehicles).toHaveLength(4);
    expect(snapshot.allies).toHaveLength(4);
    expect(snapshot.catalog).toHaveLength(9);
  });

  it("normaliza teléfonos, coordenadas con coma, tarifas con miles y llantas", () => {
    const { snapshot } = snapshotFromCsv(fixtureFiles());
    expect(snapshot.drivers[0]!.phone).toBe("15550100001");
    expect(snapshot.allies[0]!.location).toEqual({ lat: 10.9639, lng: -74.7964 });
    expect(
      snapshot.catalog.find((c) => c.providerId === "AL-001" && c.serviceCode === "PINCHAZO")!.tariffCop,
    ).toBe(80000);
    expect(snapshot.vehicles[0]!.tires[2]).toEqual({ position: "E2-IZQ-EXT", size: "295/80R22.5" });
    expect(snapshot.workshops[2]!.base).toBeUndefined();
    expect(snapshot.staff.find((s) => s.staffId === "STF-09")!.role).toBe("DIRECTOR");
  });
});

describe("importCsv: validación por fila", () => {
  it("reporta cada fila inválida con número y motivo, y conserva las válidas", () => {
    const csv = [
      "aliado_id,nombre,telefono,lat,lng,ciudad,activo",
      "A1,Bueno,3001234567,10.9,-74.8,Barranquilla,si",
      "A2,Sin teléfono,,10.9,-74.8,,si",
      "A3,Lat mala,3001234568,abc,-74.8,,si",
      "A4,Activo raro,3001234569,10.9,-74.8,,quizas",
      "A1,Duplicado,3001234570,10.9,-74.8,,si",
      "A5,Fuera de rango,3001234571,95,-74.8,,si",
    ].join("\n");
    const r = importCsv("aliados", csv);
    expect(r.totalRows).toBe(6);
    expect(r.records.map((a) => a.allyId)).toEqual(["A1"]);
    expect(r.records[0]!.phone).toBe("573001234567");
    expect(r.errors.map((e) => e.row)).toEqual([3, 4, 5, 6, 7]);
    expect(r.errors[0]!.message).toContain("telefono: obligatorio");
    expect(r.errors[3]!.message).toContain("duplicado de la fila 2");
    expect(r.errors[4]!.message).toContain("location.lat");
  });

  it("acepta alias de columnas y cabeceras con tildes/mayúsculas", () => {
    const csv = "Placa Vehículo;Cliente ID;Tipo\nabc-123;C1;bus";
    const r = importCsv("vehiculos", csv, {
      columnAliases: { "Placa Vehículo": "placa", Tipo: "tipo_vehiculo" },
    });
    expect(r.errors).toEqual([]);
    expect(r.records[0]).toMatchObject({ plate: "ABC123", clientId: "C1", vehicleType: "bus", tires: [] });
  });

  it("valida enumeraciones de rol y tipo de recurso", () => {
    expect(
      importCsv("personal", "persona_id,nombre,telefono,rol,prioridad,activo\nP1,X,3001234567,gerente,1,si")
        .errors[0]!.message,
    ).toContain("rol");
    expect(
      importCsv(
        "catalogo",
        "servicio_codigo,servicio_nombre,tipo_recurso,recurso_id,tarifa_cop,incluye_iva,incluye_desplazamiento,es_cambio_llanta\nX,Y,grua,1,100,si,si,no",
      ).errors[0]!.message,
    ).toContain("tipo_recurso");
  });

  it("rechaza placas y llantas mal formadas", () => {
    const r = importCsv("vehiculos", "placa;cliente_id;llantas\nA1;C1;\nABC123;C1;E1-IZQ");
    expect(r.errors.map((e) => e.message)).toEqual([
      expect.stringContaining("placa"),
      expect.stringContaining("llantas"),
    ]);
  });

  it("reporta un CSV ilegible sin lanzar", () => {
    const r = importCsv("clientes", 'cliente_id,nombre\n"sin cerrar,x');
    expect(r.records).toEqual([]);
    expect(r.errors[0]!.message).toContain("CSV ilegible");
  });
});

describe("conversores", () => {
  it("parseBool", () => {
    expect(parseBool("Sí", "f")).toBe(true);
    expect(parseBool("NO", "f")).toBe(false);
    expect(parseBool("", "f")).toBe(false);
    expect(() => parseBool("tal vez", "f")).toThrow();
  });
  it("parseCop", () => {
    expect(parseCop("$ 200.000", "f")).toBe(200000);
    expect(parseCop("200000", "f")).toBe(200000);
    expect(parseCop("200,000", "f")).toBe(200000);
    expect(() => parseCop("200000,50", "f")).toThrow();
    expect(() => parseCop("", "f")).toThrow();
  });
  it("parseDecimal", () => {
    expect(parseDecimal("10,9639", "f")).toBe(10.9639);
    expect(parseDecimal("-74.78", "f")).toBe(-74.78);
    expect(() => parseDecimal("", "f")).toThrow();
    expect(() => parseDecimal("x", "f")).toThrow();
  });
  it("parseTires y detectDelimiter", () => {
    expect(parseTires(undefined)).toEqual([]);
    expect(parseTires("e1-izq:11r22.5")).toEqual([{ position: "E1-IZQ", size: "11R22.5" }]);
    expect(detectDelimiter("\uFEFFa;b;c\n1,2;3;4")).toBe(";");
    expect(detectDelimiter("a,b,c")).toBe(",");
  });
});
