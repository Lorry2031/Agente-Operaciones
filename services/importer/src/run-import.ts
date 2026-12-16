import {
  importCsv,
  isEntityKind,
  type EntityKind,
  type ImportOptions,
  type RowError,
  type WriteSummary,
} from "@lorry/providers";

/**
 * Importación de un archivo del directorio. Convención de llaves en S3:
 *   imports/<entidad>/<cualquier-nombre>.csv   (entidad: clientes, vehiculos, conductores, carros_taller,
 *                                               aliados, personal, catalogo)
 * El reporte se escribe en reports/<entidad>/<batch>.json para que operaciones vea qué filas fallaron.
 */

export interface EntityWriter {
  replaceEntity(
    kind: EntityKind,
    records: unknown[],
    importBatch: string,
    options: { prune: boolean },
  ): Promise<WriteSummary>;
}

export interface ImportReport {
  sourceKey: string;
  kind: EntityKind;
  importBatch: string;
  totalRows: number;
  validRows: number;
  errors: RowError[];
  written: number;
  pruned: number;
  pruneSkippedReason?: string;
  finishedAt: string;
}

export function kindFromKey(key: string): EntityKind | null {
  const match = /^imports\/([a-z_]+)\/[^/]+\.csv$/i.exec(decodeURIComponent(key.replace(/\+/g, " ")));
  const kind = match?.[1]?.toLowerCase();
  return kind && isEntityKind(kind) ? kind : null;
}

export async function runImport(params: {
  key: string;
  csv: string;
  importBatch: string;
  writer: EntityWriter;
  options?: ImportOptions;
  now?: () => Date;
}): Promise<ImportReport> {
  const kind = kindFromKey(params.key);
  if (!kind) throw new Error(`llave no reconocida: ${params.key} (esperado imports/<entidad>/<archivo>.csv)`);

  const result = importCsv(kind, params.csv, params.options);
  // Nunca podar con un archivo vacío o con filas inválidas: podría vaciar el directorio por error.
  const prune = result.errors.length === 0 && result.records.length > 0;
  const write =
    result.records.length > 0
      ? await params.writer.replaceEntity(kind, result.records, params.importBatch, { prune })
      : { written: 0, pruned: 0, pruneSkippedReason: "archivo sin registros válidos" };

  return {
    sourceKey: params.key,
    kind,
    importBatch: params.importBatch,
    totalRows: result.totalRows,
    validRows: result.records.length,
    errors: result.errors,
    written: write.written,
    pruned: write.pruned,
    ...(write.pruneSkippedReason ? { pruneSkippedReason: write.pruneSkippedReason } : {}),
    finishedAt: (params.now ?? (() => new Date()))().toISOString(),
  };
}

export function reportKey(report: Pick<ImportReport, "kind" | "importBatch">): string {
  return `reports/${report.kind}/${report.importBatch}.json`;
}
