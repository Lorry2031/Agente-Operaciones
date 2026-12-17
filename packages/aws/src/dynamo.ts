import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import {
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";
import { CASE_STATUSES, isTerminal, parseConfig, type OperationalConfig } from "@lorry/domain";
import {
  VersionConflictError,
  type CaseRecord,
  type CaseRepository,
  type ConfigSource,
  type ContactActivity,
  type Logger,
  type ParticipantIndex,
} from "@lorry/engine";

/**
 * Tabla Cases (ADR-0005, ampliado en ADR-0011):
 * - `CASE#<caseId>`: el caso completo, con `version` para bloqueo optimista.
 * - `COUNTER#order`: número de orden consecutivo (ADD atómico).
 * - `PART#<teléfono>`: caso activo en el que participa un recurso o coordinador.
 * Atributos planos `driverPhone`, `createdAt`, `status`, `updatedAt` alimentan los GSI byPhone/byStatus.
 */
export class DynamoCaseRepository implements CaseRepository {
  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly table: string,
  ) {}

  async nextOrderNumber(): Promise<string> {
    const out = await this.db.send(
      new UpdateCommand({
        TableName: this.table,
        Key: { pk: "COUNTER#order" },
        UpdateExpression: "SET #v = if_not_exists(#v, :start) + :one",
        ExpressionAttributeNames: { "#v": "value" },
        ExpressionAttributeValues: { ":start": 1000, ":one": 1 },
        ReturnValues: "UPDATED_NEW",
      }),
    );
    return String(out.Attributes!.value);
  }

  private item(record: CaseRecord) {
    return {
      pk: `CASE#${record.caseId}`,
      entityType: "CASE",
      status: record.workflow.status,
      open: record.workflow.phase !== "DONE",
      ...record,
    };
  }

  async create(record: CaseRecord): Promise<void> {
    await this.db.send(
      new PutCommand({
        TableName: this.table,
        Item: this.item(record),
        ConditionExpression: "attribute_not_exists(pk)",
      }),
    );
  }

  async get(caseId: string): Promise<CaseRecord | null> {
    const out = await this.db.send(
      new GetCommand({ TableName: this.table, Key: { pk: `CASE#${caseId}` }, ConsistentRead: true }),
    );
    return out.Item ? toRecord(out.Item) : null;
  }

  async getByOrder(orderNumber: string): Promise<CaseRecord | null> {
    return /^\d{1,12}$/.test(orderNumber) ? this.get(`C-${orderNumber}`) : null;
  }

  async getOpenByDriver(phone: string): Promise<CaseRecord | null> {
    const out = await this.db.send(
      new QueryCommand({
        TableName: this.table,
        IndexName: "byPhone",
        KeyConditionExpression: "driverPhone = :p",
        ExpressionAttributeValues: { ":p": phone },
        ScanIndexForward: false,
        Limit: 5,
      }),
    );
    const open = (out.Items ?? []).find((i) => i.open === true);
    // El GSI es eventualmente consistente: se relee el caso con lectura fuerte.
    return open ? this.get(String(open.caseId)) : null;
  }

  async save(record: CaseRecord): Promise<void> {
    try {
      await this.db.send(
        new PutCommand({
          TableName: this.table,
          Item: this.item(record),
          ConditionExpression: "#v = :prev",
          ExpressionAttributeNames: { "#v": "version" },
          ExpressionAttributeValues: { ":prev": record.version - 1 },
        }),
      );
    } catch (err) {
      if (err instanceof ConditionalCheckFailedException) throw new VersionConflictError(record.caseId);
      throw err;
    }
  }

  async listOpen(): Promise<CaseRecord[]> {
    const ids: string[] = [];
    for (const status of CASE_STATUSES.filter((s) => !isTerminal(s))) {
      let start: Record<string, unknown> | undefined;
      do {
        const out = await this.db.send(
          new QueryCommand({
            TableName: this.table,
            IndexName: "byStatus",
            KeyConditionExpression: "#s = :s",
            ExpressionAttributeNames: { "#s": "status" },
            ExpressionAttributeValues: { ":s": status },
            ...(start ? { ExclusiveStartKey: start } : {}),
          }),
        );
        for (const i of out.Items ?? [])
          if (String(i.pk).startsWith("CASE#")) ids.push(String(i.pk).slice(5));
        start = out.LastEvaluatedKey;
      } while (start);
    }
    const records = await Promise.all(ids.map((id) => this.get(id)));
    return records.filter((r): r is CaseRecord => r !== null && r.workflow.phase !== "DONE");
  }

  /**
   * Guarda el task token de Step Functions solo si el caso no cambió desde que se leyó: si cambió,
   * el llamador debe liberar el token de inmediato para volver a decidir con el estado nuevo.
   */
  async registerWait(record: CaseRecord, token: string, waitUntil: number): Promise<boolean> {
    try {
      await this.db.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { pk: `CASE#${record.caseId}` },
          UpdateExpression: "SET waitToken = :t, waitUntil = :u, #v = :next",
          ConditionExpression: "#v = :prev",
          ExpressionAttributeNames: { "#v": "version" },
          ExpressionAttributeValues: {
            ":t": token,
            ":u": waitUntil,
            ":prev": record.version,
            ":next": record.version + 1,
          },
        }),
      );
      return true;
    } catch (err) {
      if (err instanceof ConditionalCheckFailedException) return false;
      throw err;
    }
  }
}

function toRecord(item: Record<string, unknown>): CaseRecord {
  const rest: Record<string, unknown> = { ...item };
  for (const k of ["pk", "entityType", "status", "open"]) delete rest[k];
  return rest as unknown as CaseRecord;
}

/** Última entrada por número, en la tabla InboundDedup (TTL de 2 días: la ventana es de 24 h). */
export class DynamoContactActivity implements ContactActivity {
  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly table: string,
  ) {}

  async recordInbound(phone: string, at: number): Promise<void> {
    try {
      await this.db.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { pk: `ACT#${phone}` },
          UpdateExpression: "SET lastInboundAt = :t, expiresAt = :e",
          ConditionExpression: "attribute_not_exists(lastInboundAt) OR lastInboundAt < :t",
          ExpressionAttributeValues: { ":t": at, ":e": Math.floor(at / 1000) + 2 * 86400 },
        }),
      );
    } catch (err) {
      if (!(err instanceof ConditionalCheckFailedException)) throw err;
    }
  }

  async lastInboundAt(phone: string): Promise<number | null> {
    const out = await this.db.send(new GetCommand({ TableName: this.table, Key: { pk: `ACT#${phone}` } }));
    return typeof out.Item?.lastInboundAt === "number" ? out.Item.lastInboundAt : null;
  }
}

export class DynamoParticipantIndex implements ParticipantIndex {
  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly table: string,
  ) {}

  async set(phone: string, caseId: string): Promise<void> {
    await this.db.send(new PutCommand({ TableName: this.table, Item: { pk: `PART#${phone}`, caseId } }));
  }

  async get(phone: string): Promise<string | null> {
    const out = await this.db.send(new GetCommand({ TableName: this.table, Key: { pk: `PART#${phone}` } }));
    return typeof out.Item?.caseId === "string" ? out.Item.caseId : null;
  }

  async clear(phone: string, caseId: string): Promise<void> {
    try {
      await this.db.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { pk: `PART#${phone}` },
          UpdateExpression: "REMOVE caseId",
          ConditionExpression: "caseId = :c",
          ExpressionAttributeValues: { ":c": caseId },
        }),
      );
    } catch (err) {
      if (!(err instanceof ConditionalCheckFailedException)) throw err;
    }
  }
}

/**
 * Parámetros operativos en la tabla Config (`pk = "operational"`, atributo `value`). Caché corta para
 * que un cambio del tope o de los tiempos se aplique en un minuto sin redesplegar.
 * Un valor inválido no tumba la operación: se registra y se siguen usando los últimos válidos.
 */
export class DynamoConfigSource implements ConfigSource {
  private cached: { value: OperationalConfig; at: number } | null = null;

  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly table: string,
    private readonly logger: Logger,
    private readonly ttlMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  async get(): Promise<OperationalConfig> {
    if (this.cached && this.now() - this.cached.at < this.ttlMs) return this.cached.value;
    const out = await this.db.send(new GetCommand({ TableName: this.table, Key: { pk: "operational" } }));
    let value: OperationalConfig;
    try {
      value = parseConfig(out.Item?.value ?? {});
    } catch (err) {
      this.logger.error("configuración operativa inválida; se usa la anterior", { error: String(err) });
      value = this.cached?.value ?? parseConfig({});
    }
    this.cached = { value, at: this.now() };
    return value;
  }
}
