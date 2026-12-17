import { emptySnapshot, type DirectorySnapshot } from "./in-memory-directory.js";
import { importCsv, type EntityKind, type ImportResult } from "./csv/import-csv.js";

const SNAPSHOT_FIELD: { [K in EntityKind]: keyof DirectorySnapshot } = {
  clientes: "clients",
  vehiculos: "vehicles",
  conductores: "drivers",
  carros_taller: "workshops",
  aliados: "allies",
  personal: "staff",
  catalogo: "catalog",
};

/** Arma un directorio en memoria a partir de varios CSV (simulador, evals, pruebas). */
export function snapshotFromCsv(files: Partial<Record<EntityKind, string>>): {
  snapshot: DirectorySnapshot;
  results: ImportResult[];
} {
  const snapshot = emptySnapshot();
  const results: ImportResult[] = [];
  for (const [kind, csv] of Object.entries(files) as Array<[EntityKind, string]>) {
    const result = importCsv(kind, csv);
    results.push(result);
    (snapshot[SNAPSHOT_FIELD[kind]] as unknown[]) = result.records;
  }
  return { snapshot, results };
}
