import type { CatalogEntry, Contact, ContactRole } from "@lorry/domain";
import type { EntityKind, EntityTypeMap } from "../csv/import-csv.js";

/**
 * Diseño de la tabla Directory (ADR-0005):
 *   pk = "<TIPO>#<id>", sk = "META"
 *   entityType  → GSI "byType" (pk entityType, sk pk): listar carros talleres, aliados, personal.
 *   phone       → GSI "byPhone" (disperso): identificar a quien escribe.
 *   importBatch → permite podar registros que desaparecen en una nueva importación completa.
 *   data        → la entidad validada tal cual.
 *
 * Tabla ServiceCatalog: pk = "SERVICE#<código>", sk = "<ALLY|WORKSHOP>#<id>".
 */

export const ENTITY_TYPE: Record<Exclude<EntityKind, "catalogo">, string> = {
  clientes: "CLIENT",
  vehiculos: "VEHICLE",
  conductores: "DRIVER",
  carros_taller: "WORKSHOP",
  aliados: "ALLY",
  personal: "STAFF",
};

export interface DirectoryItem {
  pk: string;
  sk: "META";
  entityType: string;
  phone?: string;
  contactRole?: ContactRole;
  contactName?: string;
  clientId?: string;
  importBatch: string;
  data: unknown;
}

export interface CatalogItem {
  pk: string;
  sk: string;
  importBatch: string;
  data: CatalogEntry;
}

export function directoryKey(kind: Exclude<EntityKind, "catalogo">, id: string): string {
  return `${ENTITY_TYPE[kind]}#${id}`;
}

export function toDirectoryItem<K extends Exclude<EntityKind, "catalogo">>(
  kind: K,
  record: EntityTypeMap[K],
  importBatch: string,
): DirectoryItem {
  const base = { sk: "META" as const, entityType: ENTITY_TYPE[kind], importBatch, data: record };
  switch (kind) {
    case "clientes": {
      const r = record as EntityTypeMap["clientes"];
      return { ...base, pk: directoryKey(kind, r.clientId) };
    }
    case "vehiculos": {
      const r = record as EntityTypeMap["vehiculos"];
      return { ...base, pk: directoryKey(kind, r.plate), clientId: r.clientId };
    }
    case "conductores": {
      const r = record as EntityTypeMap["conductores"];
      return {
        ...base,
        pk: directoryKey(kind, r.driverId),
        phone: r.phone,
        contactRole: "DRIVER",
        contactName: r.name,
        clientId: r.clientId,
      };
    }
    case "carros_taller": {
      const r = record as EntityTypeMap["carros_taller"];
      return {
        ...base,
        pk: directoryKey(kind, r.workshopId),
        phone: r.driverPhone,
        contactRole: "WORKSHOP",
        contactName: r.driverName,
      };
    }
    case "aliados": {
      const r = record as EntityTypeMap["aliados"];
      return {
        ...base,
        pk: directoryKey(kind, r.allyId),
        phone: r.phone,
        contactRole: "ALLY",
        contactName: r.name,
      };
    }
    case "personal": {
      const r = record as EntityTypeMap["personal"];
      // El personal inactivo no se indexa por teléfono: deja de ser reconocido como coordinador.
      return {
        ...base,
        pk: directoryKey(kind, r.staffId),
        ...(r.active ? { phone: r.phone, contactRole: r.role, contactName: r.name } : {}),
      };
    }
  }
  throw new Error(`entidad no soportada: ${String(kind)}`);
}

export function toCatalogItem(entry: CatalogEntry, importBatch: string): CatalogItem {
  return {
    pk: `SERVICE#${entry.serviceCode}`,
    sk: `${entry.providerType}#${entry.providerId}`,
    importBatch,
    data: entry,
  };
}

export function itemToContact(item: DirectoryItem): Contact | null {
  if (!item.phone || !item.contactRole) return null;
  return {
    phone: item.phone,
    role: item.contactRole,
    name: item.contactName,
    refId: item.pk.split("#").slice(1).join("#"),
    clientId: item.clientId,
  };
}
