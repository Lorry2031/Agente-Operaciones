import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  InMemoryDirectory,
  isEntityKind,
  snapshotFromCsv,
  type EntityKind,
  type ImportResult,
} from "@lorry/providers";

export const DEFAULT_FIXTURES = fileURLToPath(new URL("../fixtures/directorio", import.meta.url));

export function loadDirectory(dir = DEFAULT_FIXTURES): {
  directory: InMemoryDirectory;
  results: ImportResult[];
} {
  const files: Partial<Record<EntityKind, string>> = {};
  for (const name of readdirSync(dir)) {
    const kind = name.replace(/\.csv$/i, "");
    if (isEntityKind(kind)) files[kind] = readFileSync(join(dir, name), "utf8");
  }
  const { snapshot, results } = snapshotFromCsv(files);
  return { directory: new InMemoryDirectory(snapshot), results };
}
