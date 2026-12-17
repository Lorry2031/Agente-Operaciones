import { describe, expect, it, vi } from "vitest";
import { kindFromKey, reportKey, runImport, type EntityWriter } from "../src/index.js";

function writer(): EntityWriter & { replaceEntity: ReturnType<typeof vi.fn> } {
  return {
    replaceEntity: vi.fn(async (_k, records: unknown[], _b, o: { prune: boolean }) => ({
      written: records.length,
      pruned: o.prune ? 2 : 0,
      ...(o.prune ? {} : { pruneSkippedReason: "importación con errores" }),
    })),
  };
}

const CLIENTS_OK = "cliente_id;nombre;contrato_vigente\nC1;Uno;si\nC2;Dos;no";
const CLIENTS_BAD = "cliente_id;nombre;contrato_vigente\nC1;Uno;si\n;SinId;si";

describe("kindFromKey", () => {
  it.each([
    ["imports/aliados/2026-12-16.csv", "aliados"],
    ["imports/carros_taller/export+control+center.csv", "carros_taller"],
    ["imports/CATALOGO/x.csv", "catalogo"],
  ])("%s → %s", (key, kind) => expect(kindFromKey(key)).toBe(kind));

  it.each(["imports/gruas/x.csv", "aliados/x.csv", "imports/aliados/sub/x.csv", "imports/aliados/x.xlsx"])(
    "rechaza %s",
    (key) => expect(kindFromKey(key)).toBeNull(),
  );
});

describe("runImport", () => {
  it("escribe y poda cuando no hay errores", async () => {
    const w = writer();
    const r = await runImport({
      key: "imports/clientes/a.csv",
      csv: CLIENTS_OK,
      importBatch: "b1",
      writer: w,
      now: () => new Date(0),
    });
    expect(w.replaceEntity).toHaveBeenCalledWith("clientes", expect.any(Array), "b1", { prune: true });
    expect(r).toMatchObject({
      kind: "clientes",
      totalRows: 2,
      validRows: 2,
      errors: [],
      written: 2,
      pruned: 2,
      finishedAt: "1970-01-01T00:00:00.000Z",
    });
    expect(reportKey(r)).toBe("reports/clientes/b1.json");
  });

  it("con filas inválidas escribe las válidas pero no poda", async () => {
    const w = writer();
    const r = await runImport({
      key: "imports/clientes/a.csv",
      csv: CLIENTS_BAD,
      importBatch: "b2",
      writer: w,
    });
    expect(w.replaceEntity).toHaveBeenCalledWith("clientes", expect.any(Array), "b2", { prune: false });
    expect(r.validRows).toBe(1);
    expect(r.errors).toEqual([{ row: 3, message: "cliente_id: obligatorio" }]);
    expect(r.pruneSkippedReason).toBeDefined();
  });

  it("un archivo sin registros válidos no toca la base", async () => {
    const w = writer();
    const r = await runImport({
      key: "imports/clientes/a.csv",
      csv: "cliente_id;nombre;contrato_vigente\n",
      importBatch: "b3",
      writer: w,
    });
    expect(w.replaceEntity).not.toHaveBeenCalled();
    expect(r).toMatchObject({ written: 0, pruned: 0, pruneSkippedReason: "archivo sin registros válidos" });
  });

  it("rechaza llaves fuera de la convención", async () => {
    await expect(
      runImport({ key: "otra/cosa.csv", csv: "", importBatch: "b", writer: writer() }),
    ).rejects.toThrow("llave no reconocida");
  });
});
