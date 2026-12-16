import {
  BatchWriteCommand,
  GetCommand,
  QueryCommand,
  type DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";
import type { Ally, CatalogEntry, Client, Contact, Driver, Staff, Vehicle, Workshop } from "@lorry/domain";
import { pickContact, type DirectoryProvider } from "../directory-provider.js";
import type { EntityKind, EntityTypeMap } from "../csv/import-csv.js";
import {
  ENTITY_TYPE,
  directoryKey,
  itemToContact,
  toCatalogItem,
  toDirectoryItem,
  type CatalogItem,
  type DirectoryItem,
} from "./directory-items.js";

export interface DynamoDirectoryTables {
  directoryTable: string;
  catalogTable: string;
}

async function queryAll<T>(
  db: DynamoDBDocumentClient,
  input: ConstructorParameters<typeof QueryCommand>[0],
): Promise<T[]> {
  const items: T[] = [];
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const res = await db.send(new QueryCommand({ ...input, ExclusiveStartKey }));
    items.push(...((res.Items ?? []) as T[]));
    ExclusiveStartKey = res.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}

/** Lectura del directorio desde DynamoDB. */
export class DynamoDirectory implements DirectoryProvider {
  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly tables: DynamoDirectoryTables,
  ) {}

  async identifyContact(phone: string): Promise<Contact> {
    const items = await queryAll<DirectoryItem>(this.db, {
      TableName: this.tables.directoryTable,
      IndexName: "byPhone",
      KeyConditionExpression: "phone = :p",
      ExpressionAttributeValues: { ":p": phone },
    });
    return pickContact(
      phone,
      items.map(itemToContact).filter((c): c is Contact => c !== null),
    );
  }

  private async get<T>(pk: string): Promise<T | null> {
    const res = await this.db.send(
      new GetCommand({ TableName: this.tables.directoryTable, Key: { pk, sk: "META" } }),
    );
    return res.Item ? ((res.Item as DirectoryItem).data as T) : null;
  }

  private async listType<T>(kind: Exclude<EntityKind, "catalogo">): Promise<T[]> {
    const items = await queryAll<DirectoryItem>(this.db, {
      TableName: this.tables.directoryTable,
      IndexName: "byType",
      KeyConditionExpression: "entityType = :t",
      ExpressionAttributeValues: { ":t": ENTITY_TYPE[kind] },
    });
    return items.map((i) => i.data as T);
  }

  async getVehicle(plate: string): Promise<{ vehicle: Vehicle; client: Client } | null> {
    const vehicle = await this.get<Vehicle>(directoryKey("vehiculos", plate));
    if (!vehicle) return null;
    const client = await this.get<Client>(directoryKey("clientes", vehicle.clientId));
    return client ? { vehicle, client } : null;
  }

  getDriver(driverId: string): Promise<Driver | null> {
    return this.get<Driver>(directoryKey("conductores", driverId));
  }

  async listActiveWorkshops(): Promise<Workshop[]> {
    return (await this.listType<Workshop>("carros_taller")).filter((w) => w.active);
  }

  async listActiveAllies(): Promise<Ally[]> {
    return (await this.listType<Ally>("aliados")).filter((a) => a.active);
  }

  async listStaff(role?: Staff["role"]): Promise<Staff[]> {
    return (await this.listType<Staff>("personal"))
      .filter((s) => s.active && (!role || s.role === role))
      .sort((a, b) => a.priority - b.priority);
  }

  async getCatalogEntries(serviceCode: string): Promise<CatalogEntry[]> {
    const items = await queryAll<CatalogItem>(this.db, {
      TableName: this.tables.catalogTable,
      KeyConditionExpression: "pk = :pk",
      ExpressionAttributeValues: { ":pk": `SERVICE#${serviceCode}` },
    });
    return items.map((i) => i.data);
  }

  async listServices(): Promise<Array<{ serviceCode: string; serviceName: string }>> {
    // El catálogo es pequeño (servicios × ~100 aliados); un scan paginado por pk sería equivalente.
    const items = await queryAll<CatalogItem>(this.db, {
      TableName: this.tables.catalogTable,
      IndexName: "byType",
      KeyConditionExpression: "entityType = :t",
      ExpressionAttributeValues: { ":t": "CATALOG" },
    });
    const byCode = new Map(items.map((i) => [i.data.serviceCode, i.data.serviceName]));
    return [...byCode].map(([serviceCode, serviceName]) => ({ serviceCode, serviceName }));
  }
}

export interface WriteSummary {
  written: number;
  pruned: number;
  pruneSkippedReason?: string;
}

/**
 * Escritura de una importación completa de una entidad. Hace upsert de todos los registros con un
 * nuevo importBatch y, solo si la importación no tuvo errores, poda los que ya no vienen en el archivo
 * (por ejemplo, un aliado retirado). Si hubo filas inválidas no se poda: borrar un registro porque su
 * fila vino mal sería peor que conservarlo desactualizado.
 */
export class DynamoDirectoryWriter {
  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly tables: DynamoDirectoryTables,
  ) {}

  async replaceEntity<K extends EntityKind>(
    kind: K,
    records: EntityTypeMap[K][],
    importBatch: string,
    options: { prune: boolean },
  ): Promise<WriteSummary> {
    const isCatalog = kind === "catalogo";
    const table = isCatalog ? this.tables.catalogTable : this.tables.directoryTable;
    const items = records.map((r) =>
      isCatalog
        ? { ...toCatalogItem(r as CatalogEntry, importBatch), entityType: "CATALOG" }
        : toDirectoryItem(
            kind as Exclude<EntityKind, "catalogo">,
            r as EntityTypeMap[Exclude<EntityKind, "catalogo">],
            importBatch,
          ),
    );

    await this.batchWrite(
      table,
      items.map((Item) => ({ PutRequest: { Item } })),
    );

    if (!options.prune)
      return { written: items.length, pruned: 0, pruneSkippedReason: "importación con errores" };

    const existing = await queryAll<{ pk: string; sk: string; importBatch: string }>(this.db, {
      TableName: table,
      IndexName: "byType",
      KeyConditionExpression: "entityType = :t",
      ExpressionAttributeValues: {
        ":t": isCatalog ? "CATALOG" : ENTITY_TYPE[kind as Exclude<EntityKind, "catalogo">],
      },
      ProjectionExpression: "pk, sk, importBatch",
    });
    const stale = existing.filter((i) => i.importBatch !== importBatch);
    await this.batchWrite(
      table,
      stale.map((i) => ({ DeleteRequest: { Key: { pk: i.pk, sk: i.sk } } })),
    );
    return { written: items.length, pruned: stale.length };
  }

  private async batchWrite(table: string, requests: Record<string, unknown>[]): Promise<void> {
    for (let i = 0; i < requests.length; i += 25) {
      let pending: Record<string, unknown>[] | undefined = requests.slice(i, i + 25);
      for (let attempt = 0; pending && pending.length > 0; attempt++) {
        if (attempt > 5)
          throw new Error(`BatchWrite: ${pending.length} elementos sin procesar tras reintentos`);
        if (attempt > 0) await new Promise((r) => setTimeout(r, 50 * 2 ** attempt));
        const res = await this.db.send(new BatchWriteCommand({ RequestItems: { [table]: pending } }));
        pending = res.UnprocessedItems?.[table] as Record<string, unknown>[] | undefined;
      }
    }
  }
}
