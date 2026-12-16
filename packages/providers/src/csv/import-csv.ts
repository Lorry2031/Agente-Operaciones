import { parse } from "csv-parse/sync";
import {
  AllySchema,
  CatalogEntrySchema,
  ClientSchema,
  DriverSchema,
  StaffSchema,
  VehicleSchema,
  WorkshopSchema,
  normalizePhone,
  normalizePlate,
  type Ally,
  type CatalogEntry,
  type Client,
  type Driver,
  type Staff,
  type Vehicle,
  type Workshop,
} from "@lorry/domain";
import type { z } from "zod";

/**
 * Importador de CSV exportados de Control Center / módulo de aliados (formato en docs/data/csv-format.md).
 *
 * Tolerante con lo que produce Excel en Colombia: separador ";" o ",", BOM, miles con punto
 * ("$ 80.000"), decimales con coma ("10,9639") y booleanos "sí/no". Las columnas se pueden renombrar
 * con `columnAliases` para adaptar exportaciones reales sin tocar código.
 */

export const ENTITY_KINDS = [
  "clientes",
  "vehiculos",
  "conductores",
  "carros_taller",
  "aliados",
  "personal",
  "catalogo",
] as const;
export type EntityKind = (typeof ENTITY_KINDS)[number];

export interface EntityTypeMap {
  clientes: Client;
  vehiculos: Vehicle;
  conductores: Driver;
  carros_taller: Workshop;
  aliados: Ally;
  personal: Staff;
  catalogo: CatalogEntry;
}

export interface RowError {
  /** Número de fila en el archivo (la cabecera es la fila 1). */
  row: number;
  message: string;
}

export interface ImportResult<K extends EntityKind = EntityKind> {
  kind: K;
  records: EntityTypeMap[K][];
  errors: RowError[];
  totalRows: number;
}

export interface ImportOptions {
  /** Alias de columna → nombre canónico, ej. { "Placa Vehículo": "placa" }. */
  columnAliases?: Record<string, string>;
}

type Row = Record<string, string>;

class FieldError extends Error {}

const TRUE = new Set(["si", "sí", "s", "true", "1", "x", "activo", "vigente", "yes", "y"]);
const FALSE = new Set(["no", "n", "false", "0", "", "inactivo", "vencido"]);

export function parseBool(raw: string | undefined, field: string): boolean {
  const v = (raw ?? "").trim().toLowerCase();
  if (TRUE.has(v)) return true;
  if (FALSE.has(v)) return false;
  throw new FieldError(`${field}: valor booleano no reconocido "${raw}"`);
}

/** Pesos colombianos: enteros, se descartan símbolos y separadores de miles. */
export function parseCop(raw: string | undefined, field: string): number {
  const v = (raw ?? "").trim();
  if (/[.,]\d{1,2}$/.test(v))
    throw new FieldError(`${field}: la tarifa en COP no debe tener centavos "${raw}"`);
  const digits = v.replace(/[^\d]/g, "");
  if (!digits) throw new FieldError(`${field}: valor en COP vacío o inválido "${raw}"`);
  return Number(digits);
}

export function parseDecimal(raw: string | undefined, field: string): number {
  const v = (raw ?? "").trim();
  const normalized = v.includes(".") ? v.replace(/,/g, "") : v.replace(",", ".");
  const n = Number(normalized);
  if (v === "" || !Number.isFinite(n)) throw new FieldError(`${field}: número inválido "${raw}"`);
  return n;
}

function required(row: Row, field: string): string {
  const v = row[field]?.trim();
  if (!v) throw new FieldError(`${field}: obligatorio`);
  return v;
}

function optional(row: Row, field: string): string | undefined {
  const v = row[field]?.trim();
  return v ? v : undefined;
}

function phoneField(row: Row, field: string): string {
  const raw = required(row, field);
  const phone = normalizePhone(raw);
  if (!phone) throw new FieldError(`${field}: teléfono inválido "${raw}"`);
  return phone;
}

/** "E1-IZQ:295/80R22.5|E1-DER:295/80R22.5" → [{position, size}] */
export function parseTires(raw: string | undefined): Array<{ position: string; size: string }> {
  if (!raw?.trim()) return [];
  return raw.split("|").map((pair) => {
    const [position, size] = pair.split(":").map((s) => s?.trim());
    if (!position || !size) throw new FieldError(`llantas: par inválido "${pair}" (formato POSICION:MEDIDA)`);
    return { position: position.toUpperCase(), size: size.toUpperCase() };
  });
}

const MAPPERS: { [K in EntityKind]: (row: Row) => unknown } = {
  clientes: (r) => ({
    clientId: required(r, "cliente_id"),
    name: required(r, "nombre"),
    contractActive: parseBool(r.contrato_vigente, "contrato_vigente"),
    contractEnd: optional(r, "fin_contrato"),
  }),
  vehiculos: (r) => {
    const raw = required(r, "placa");
    const plate = normalizePlate(raw);
    if (!plate) throw new FieldError(`placa: inválida "${raw}"`);
    return {
      plate,
      clientId: required(r, "cliente_id"),
      vehicleType: optional(r, "tipo_vehiculo"),
      driverId: optional(r, "conductor_id"),
      tires: parseTires(r.llantas),
    };
  },
  conductores: (r) => ({
    driverId: required(r, "conductor_id"),
    name: required(r, "nombre"),
    phone: phoneField(r, "telefono"),
    clientId: required(r, "cliente_id"),
  }),
  carros_taller: (r) => ({
    workshopId: required(r, "carro_taller_id"),
    name: required(r, "nombre"),
    driverName: required(r, "conductor_nombre"),
    driverPhone: phoneField(r, "conductor_telefono"),
    active: parseBool(r.activo, "activo"),
    base:
      optional(r, "base_lat") && optional(r, "base_lng")
        ? { lat: parseDecimal(r.base_lat, "base_lat"), lng: parseDecimal(r.base_lng, "base_lng") }
        : undefined,
  }),
  aliados: (r) => ({
    allyId: required(r, "aliado_id"),
    name: required(r, "nombre"),
    phone: phoneField(r, "telefono"),
    location: { lat: parseDecimal(r.lat, "lat"), lng: parseDecimal(r.lng, "lng") },
    city: optional(r, "ciudad"),
    active: parseBool(r.activo, "activo"),
    hours: optional(r, "horario"),
  }),
  personal: (r) => {
    const rol = required(r, "rol").toLowerCase();
    const role = rol === "director" ? "DIRECTOR" : rol === "coordinador" ? "COORDINATOR" : null;
    if (!role) throw new FieldError(`rol: debe ser "coordinador" o "director", llegó "${rol}"`);
    return {
      staffId: required(r, "persona_id"),
      name: required(r, "nombre"),
      phone: phoneField(r, "telefono"),
      role,
      priority: parseDecimal(r.prioridad, "prioridad"),
      active: parseBool(r.activo, "activo"),
    };
  },
  catalogo: (r) => {
    const tipo = required(r, "tipo_recurso").toLowerCase();
    const providerType = tipo === "aliado" ? "ALLY" : tipo === "carro_taller" ? "WORKSHOP" : null;
    if (!providerType)
      throw new FieldError(`tipo_recurso: debe ser "aliado" o "carro_taller", llegó "${tipo}"`);
    return {
      serviceCode: required(r, "servicio_codigo").toUpperCase(),
      serviceName: required(r, "servicio_nombre"),
      providerType,
      providerId: required(r, "recurso_id"),
      tariffCop: parseCop(r.tarifa_cop, "tarifa_cop"),
      includesVat: parseBool(r.incluye_iva, "incluye_iva"),
      includesTravel: parseBool(r.incluye_desplazamiento, "incluye_desplazamiento"),
      isTireChange: parseBool(r.es_cambio_llanta, "es_cambio_llanta"),
    };
  },
};

const SCHEMAS: { [K in EntityKind]: z.ZodType<EntityTypeMap[K]> } = {
  clientes: ClientSchema,
  vehiculos: VehicleSchema as z.ZodType<Vehicle>,
  conductores: DriverSchema,
  carros_taller: WorkshopSchema,
  aliados: AllySchema,
  personal: StaffSchema,
  catalogo: CatalogEntrySchema,
};

/** Clave natural de cada entidad, para detectar duplicados dentro del archivo. */
const KEYS: { [K in EntityKind]: (r: EntityTypeMap[K]) => string } = {
  clientes: (r) => r.clientId,
  vehiculos: (r) => r.plate,
  conductores: (r) => r.driverId,
  carros_taller: (r) => r.workshopId,
  aliados: (r) => r.allyId,
  personal: (r) => r.staffId,
  catalogo: (r) => `${r.serviceCode}|${r.providerType}|${r.providerId}`,
};

export function detectDelimiter(csv: string): ";" | "," {
  const header = csv.replace(/^\uFEFF/, "").split(/\r?\n/, 1)[0] ?? "";
  return (header.match(/;/g)?.length ?? 0) > (header.match(/,/g)?.length ?? 0) ? ";" : ",";
}

function canonicalHeader(header: string, aliases: Record<string, string>): string {
  const trimmed = header.trim();
  const aliased = aliases[trimmed] ?? trimmed;
  return aliased
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
}

export function isEntityKind(value: string): value is EntityKind {
  return (ENTITY_KINDS as readonly string[]).includes(value);
}

export function importCsv<K extends EntityKind>(
  kind: K,
  csv: string,
  options: ImportOptions = {},
): ImportResult<K> {
  const aliases = options.columnAliases ?? {};
  let rows: Row[];
  try {
    rows = parse(csv, {
      bom: true,
      delimiter: detectDelimiter(csv),
      columns: (headers: string[]) => headers.map((h) => canonicalHeader(h, aliases)),
      skip_empty_lines: true,
      trim: true,
      relax_column_count: true,
    }) as Row[];
  } catch (e) {
    return {
      kind,
      records: [],
      errors: [{ row: 0, message: `CSV ilegible: ${(e as Error).message}` }],
      totalRows: 0,
    };
  }

  const records: EntityTypeMap[K][] = [];
  const errors: RowError[] = [];
  const seen = new Map<string, number>();

  rows.forEach((row, index) => {
    const rowNumber = index + 2;
    try {
      const parsed = SCHEMAS[kind].safeParse(MAPPERS[kind](row));
      if (!parsed.success) {
        const msg = parsed.error.issues.map((i) => `${i.path.join(".") || "fila"}: ${i.message}`).join("; ");
        errors.push({ row: rowNumber, message: msg });
        return;
      }
      const key = KEYS[kind](parsed.data);
      const prev = seen.get(key);
      if (prev !== undefined) {
        errors.push({ row: rowNumber, message: `duplicado de la fila ${prev} (${key})` });
        return;
      }
      seen.set(key, rowNumber);
      records.push(parsed.data);
    } catch (e) {
      if (e instanceof FieldError) errors.push({ row: rowNumber, message: e.message });
      else throw e;
    }
  });

  return { kind, records, errors, totalRows: rows.length };
}
