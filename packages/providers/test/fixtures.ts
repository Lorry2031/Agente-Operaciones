import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { isEntityKind, type EntityKind } from "../src/index.js";

export const FIXTURE_DIR = fileURLToPath(
  new URL("../../../tools/simulator/fixtures/directorio", import.meta.url),
);

export function fixtureFiles(): Partial<Record<EntityKind, string>> {
  const files: Partial<Record<EntityKind, string>> = {};
  for (const name of readdirSync(FIXTURE_DIR)) {
    const kind = name.replace(/\.csv$/, "");
    if (isEntityKind(kind)) files[kind] = readFileSync(join(FIXTURE_DIR, name), "utf8");
  }
  return files;
}
