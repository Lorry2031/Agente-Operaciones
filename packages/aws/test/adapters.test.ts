import { ConditionalCheckFailedException, DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { EventBridgeClient, PutEventsCommand } from "@aws-sdk/client-eventbridge";
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import {
  ExecutionAlreadyExists,
  SendTaskSuccessCommand,
  SFNClient,
  StartExecutionCommand,
} from "@aws-sdk/client-sfn";
import {
  GetTranscriptionJobCommand,
  StartTranscriptionJobCommand,
  TranscribeClient,
} from "@aws-sdk/client-transcribe";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { parseConfig } from "@lorry/domain";
import { RecordingLogger, VersionConflictError, emptyFacts, type CaseRecord } from "@lorry/engine";
import { initialWorkflowState } from "@lorry/rules";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it } from "vitest";
import {
  DynamoCaseRepository,
  DynamoConfigSource,
  DynamoContactActivity,
  DynamoConversationStore,
  DynamoParticipantIndex,
  EventBridgeMetrics,
  S3MediaStore,
  StepFunctionsWakeScheduler,
  TranscribeTranscriber,
  extensionFor,
  readEnv,
} from "../src/index.js";

const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: "us-east-1" }));
const ddb = mockClient(DynamoDBDocumentClient);
const sfn = mockClient(SFNClient);
const eb = mockClient(EventBridgeClient);
const s3 = mockClient(S3Client);
const tr = mockClient(TranscribeClient);

const T0 = Date.UTC(2026, 11, 17, 13, 0, 0);

function record(over: Partial<CaseRecord> = {}): CaseRecord {
  return {
    caseId: "C-1001",
    orderNumber: "1001",
    driverPhone: "15550100001",
    version: 1,
    createdAt: T0,
    updatedAt: T0,
    workflow: initialWorkflowState({ caseId: "C-1001", now: T0, staff: [] }),
    facts: emptyFacts(),
    wakeAt: T0 + 60_000,
    statusHistory: [{ status: "NUEVO", at: T0 }],
    ...over,
  };
}

const conditionalFailure = () => new ConditionalCheckFailedException({ message: "x", $metadata: {} });

beforeEach(() => {
  ddb.reset();
  sfn.reset();
  eb.reset();
  s3.reset();
  tr.reset();
});

describe("DynamoCaseRepository", () => {
  const repo = new DynamoCaseRepository(doc, "Cases");

  it("numera órdenes con ADD atómico desde 1000", async () => {
    ddb.on(UpdateCommand).resolves({ Attributes: { value: 1001 } });
    expect(await repo.nextOrderNumber()).toBe("1001");
    expect(ddb.commandCalls(UpdateCommand)[0]!.args[0].input.Key).toEqual({ pk: "COUNTER#order" });
  });

  it("crea sin pisar y guarda atributos planos para los índices", async () => {
    ddb.on(PutCommand).resolves({});
    await repo.create(record());
    const input = ddb.commandCalls(PutCommand)[0]!.args[0].input;
    expect(input.ConditionExpression).toBe("attribute_not_exists(pk)");
    expect(input.Item).toMatchObject({
      pk: "CASE#C-1001",
      status: "NUEVO",
      open: true,
      driverPhone: "15550100001",
      createdAt: T0,
    });
  });

  it("guardar exige la versión anterior y traduce el conflicto", async () => {
    ddb.on(PutCommand).rejectsOnce(conditionalFailure()).resolves({});
    await expect(repo.save(record({ version: 3 }))).rejects.toBeInstanceOf(VersionConflictError);
    await repo.save(record({ version: 3 }));
    expect(ddb.commandCalls(PutCommand)[1]!.args[0].input.ExpressionAttributeValues).toEqual({ ":prev": 2 });
  });

  it("otros errores al guardar se propagan", async () => {
    ddb.on(PutCommand).rejects(new Error("throttled"));
    await expect(repo.save(record())).rejects.toThrow("throttled");
  });

  it("lee el caso sin los atributos de índice y valida el número de orden", async () => {
    ddb.on(GetCommand).resolves({
      Item: { pk: "CASE#C-1001", entityType: "CASE", status: "NUEVO", open: true, ...record() },
    });
    expect(await repo.getByOrder("1001")).toEqual(record());
    expect(await repo.getByOrder("1001; DROP")).toBe(null);
    ddb.on(GetCommand).resolves({});
    expect(await repo.get("C-9")).toBe(null);
  });

  it("caso abierto por conductor: índice y relectura fuerte", async () => {
    ddb.on(QueryCommand).resolves({
      Items: [
        { caseId: "C-1002", open: false },
        { caseId: "C-1001", open: true },
      ],
    });
    ddb.on(GetCommand).resolves({ Item: { pk: "CASE#C-1001", ...record() } });
    expect((await repo.getOpenByDriver("15550100001"))!.caseId).toBe("C-1001");
    expect(ddb.commandCalls(GetCommand)[0]!.args[0].input.ConsistentRead).toBe(true);
    ddb.on(QueryCommand).resolves({});
    expect(await repo.getOpenByDriver("15550100002")).toBe(null);
  });

  it("lista abiertos paginando por estado y descarta los ya cerrados", async () => {
    ddb
      .on(QueryCommand)
      .callsFake(
        (input: { ExpressionAttributeValues: Record<string, string>; ExclusiveStartKey?: unknown }) => {
          const s = input.ExpressionAttributeValues[":s"];
          if (s === "NUEVO" && !input.ExclusiveStartKey)
            return { Items: [{ pk: "CASE#C-1" }], LastEvaluatedKey: { pk: "CASE#C-1" } };
          if (s === "NUEVO") return { Items: [{ pk: "CASE#C-2" }, { pk: "PART#x" }] };
          return {};
        },
      );
    ddb
      .on(GetCommand, { Key: { pk: "CASE#C-1" } })
      .resolves({ Item: { pk: "CASE#C-1", ...record({ caseId: "C-1" }) } });
    ddb.on(GetCommand, { Key: { pk: "CASE#C-2" } }).resolves({
      Item: {
        pk: "CASE#C-2",
        ...record({
          caseId: "C-2",
          workflow: { ...initialWorkflowState({ caseId: "C-1001", now: T0, staff: [] }), phase: "DONE" },
        }),
      },
    });
    expect((await repo.listOpen()).map((r) => r.caseId)).toEqual(["C-1"]);
  });

  it("registra la espera solo si el caso no cambió", async () => {
    ddb.on(UpdateCommand).resolvesOnce({}).rejectsOnce(conditionalFailure()).rejectsOnce(new Error("boom"));
    expect(await repo.registerWait(record({ version: 4 }), "tok", T0 + 1)).toBe(true);
    expect(ddb.commandCalls(UpdateCommand)[0]!.args[0].input.ExpressionAttributeValues).toEqual({
      ":t": "tok",
      ":u": T0 + 1,
      ":prev": 4,
      ":next": 5,
    });
    expect(await repo.registerWait(record(), "tok", T0)).toBe(false);
    await expect(repo.registerWait(record(), "tok", T0)).rejects.toThrow("boom");
  });
});

describe("actividad, participantes y configuración", () => {
  it("la última entrada solo avanza y lee null si no hay", async () => {
    const act = new DynamoContactActivity(doc, "Dedup");
    ddb.on(UpdateCommand).rejectsOnce(conditionalFailure()).rejectsOnce(new Error("x"));
    await act.recordInbound("1555", T0);
    await expect(act.recordInbound("1555", T0)).rejects.toThrow("x");
    ddb
      .on(GetCommand)
      .resolvesOnce({ Item: { lastInboundAt: T0 } })
      .resolvesOnce({});
    expect(await act.lastInboundAt("1555")).toBe(T0);
    expect(await act.lastInboundAt("1555")).toBe(null);
  });

  it("índice de participantes: limpiar solo si apunta al mismo caso", async () => {
    const idx = new DynamoParticipantIndex(doc, "Cases");
    ddb.on(PutCommand).resolves({});
    await idx.set("1555", "C-1");
    ddb
      .on(GetCommand)
      .resolvesOnce({ Item: { caseId: "C-1" } })
      .resolvesOnce({});
    expect(await idx.get("1555")).toBe("C-1");
    expect(await idx.get("1555")).toBe(null);
    ddb.on(UpdateCommand).rejectsOnce(conditionalFailure()).rejectsOnce(new Error("y"));
    await idx.clear("1555", "C-2");
    await expect(idx.clear("1555", "C-2")).rejects.toThrow("y");
  });

  it("configuración con caché y respaldo ante valores inválidos", async () => {
    let now = T0;
    const logger = new RecordingLogger();
    const cfg = new DynamoConfigSource(doc, "Config", logger, 60_000, () => now);
    ddb
      .on(GetCommand)
      .resolvesOnce({})
      .resolvesOnce({ Item: { value: { approvalCap: { amountCop: "mucho" } } } });
    expect(await cfg.get()).toEqual(parseConfig({}));
    expect(await cfg.get()).toEqual(parseConfig({}));
    expect(ddb.commandCalls(GetCommand)).toHaveLength(1);
    now += 61_000;
    expect(await cfg.get()).toEqual(parseConfig({}));
    expect(logger.lines.some((e) => e.level === "error")).toBe(true);
  });
});

describe("StepFunctionsWakeScheduler", () => {
  const logger = new RecordingLogger();
  const sched = new StepFunctionsWakeScheduler(new SFNClient({}), "arn:sm", logger);

  it("arranca una ejecución por caso, idempotente", async () => {
    sfn
      .on(StartExecutionCommand)
      .resolvesOnce({})
      .rejectsOnce(new ExecutionAlreadyExists({ message: "x", $metadata: {} }));
    await sched.schedule(record(), null);
    await sched.schedule(record(), null);
    expect(sfn.commandCalls(StartExecutionCommand)[0]!.args[0].input).toMatchObject({
      name: "C-1001",
      stateMachineArn: "arn:sm",
    });
    sfn.on(StartExecutionCommand).rejects(new Error("denied"));
    await expect(sched.schedule(record(), null)).rejects.toThrow("denied");
  });

  it("libera la espera solo si hay que despertar antes o el caso terminó", async () => {
    sfn.on(SendTaskSuccessCommand).resolves({});
    await sched.schedule(
      record({ version: 5, waitToken: "t", waitUntil: T0 + 120_000, wakeAt: T0 + 300_000 }),
      T0,
    );
    await sched.schedule(record({ version: 5, wakeAt: null }), T0);
    expect(sfn.commandCalls(SendTaskSuccessCommand)).toHaveLength(0);
    await sched.schedule(
      record({ version: 5, waitToken: "t", waitUntil: T0 + 120_000, wakeAt: T0 + 30_000 }),
      T0,
    );
    await sched.schedule(record({ version: 5, waitToken: "t", waitUntil: T0 + 120_000, wakeAt: null }), T0);
    expect(sfn.commandCalls(SendTaskSuccessCommand)).toHaveLength(2);
  });

  it("un token vencido no rompe el flujo", async () => {
    sfn.on(SendTaskSuccessCommand).rejects(new Error("TaskTimedOut"));
    await sched.schedule(record({ version: 2, waitToken: "t", waitUntil: T0 + 1, wakeAt: null }), T0);
    expect(logger.lines.at(-1)!.level).toBe("warn");
  });
});

describe("EventBridgeMetrics", () => {
  it("publica en lotes de 10 y falla si se rechazan entradas", async () => {
    const m = new EventBridgeMetrics(new EventBridgeClient({}), "bus");
    eb.on(PutEventsCommand).resolves({ FailedEntryCount: 0 });
    const events = Array.from({ length: 12 }, (_, i) => ({ type: "CASE_OPENED", caseId: `C-${i}`, at: T0 }));
    await m.publish(events as never);
    expect(eb.commandCalls(PutEventsCommand).map((c) => c.args[0].input.Entries!.length)).toEqual([10, 2]);
    expect(eb.commandCalls(PutEventsCommand)[0]!.args[0].input.Entries![0]).toMatchObject({
      EventBusName: "bus",
      Source: "lorry.operaciones",
      DetailType: "CASE_OPENED",
    });
    eb.on(PutEventsCommand).resolves({ FailedEntryCount: 1 });
    await expect(m.publish(events.slice(0, 1) as never)).rejects.toThrow("rechazó 1");
  });
});

describe("medios y transcripción", () => {
  it("extensiones por tipo MIME", () => {
    expect(extensionFor("audio/ogg; codecs=opus")).toBe("ogg");
    expect(extensionFor("image/jpeg")).toBe("jpg");
    expect(extensionFor("application/pdf")).toBe("bin");
  });

  it("guarda fotos cifradas bajo media/<caso>/", async () => {
    s3.on(PutObjectCommand).resolves({});
    const key = await new S3MediaStore(new S3Client({}), "bkt").save({
      caseId: "C-1",
      kind: "PHOTO",
      data: new Uint8Array([1]),
      mimeType: "image/jpeg",
      at: T0,
    });
    expect(key).toMatch(/^media\/C-1\/photo-\d+-\w+\.jpg$/);
    expect(s3.commandCalls(PutObjectCommand)[0]!.args[0].input).toMatchObject({
      Bucket: "bkt",
      ServerSideEncryption: "AES256",
    });
  });

  const transcriber = (timeoutMs = 10_000) =>
    new TranscribeTranscriber(new TranscribeClient({}), new S3Client({}), "bkt", {
      timeoutMs,
      pollMs: 1,
      sleep: async () => {},
    });
  const audio = { data: new Uint8Array([1]), mimeType: "audio/ogg" };

  it("transcribe una nota de voz", async () => {
    s3.on(PutObjectCommand).resolves({});
    tr.on(StartTranscriptionJobCommand).resolves({});
    tr.on(GetTranscriptionJobCommand)
      .resolvesOnce({ TranscriptionJob: { TranscriptionJobStatus: "IN_PROGRESS" } })
      .resolves({ TranscriptionJob: { TranscriptionJobStatus: "COMPLETED" } });
    s3.on(GetObjectCommand).resolves({
      Body: {
        transformToString: async () =>
          JSON.stringify({ results: { transcripts: [{ transcript: " se pinchó la llanta " }] } }),
      },
    } as never);
    expect(await transcriber().transcribe(audio)).toBe("se pinchó la llanta");
    expect(tr.commandCalls(StartTranscriptionJobCommand)[0]!.args[0].input).toMatchObject({
      LanguageCode: "es-US",
      MediaFormat: "ogg",
    });
  });

  it("devuelve null si falla o no termina a tiempo", async () => {
    s3.on(PutObjectCommand).resolves({});
    tr.on(StartTranscriptionJobCommand).resolves({});
    tr.on(GetTranscriptionJobCommand).resolves({ TranscriptionJob: { TranscriptionJobStatus: "FAILED" } });
    expect(await transcriber().transcribe(audio)).toBe(null);
    tr.on(GetTranscriptionJobCommand).resolves({
      TranscriptionJob: { TranscriptionJobStatus: "IN_PROGRESS" },
    });
    expect(await transcriber(0).transcribe(audio)).toBe(null);
  });
});

describe("DynamoConversationStore", () => {
  it("guarda turnos por caso con TTL y los devuelve en orden", async () => {
    const store = new DynamoConversationStore(doc, "Messages", 30);
    ddb.on(PutCommand).resolves({});
    await store.append("C-1", { role: "user", text: "hola", at: T0 });
    expect(ddb.commandCalls(PutCommand)[0]!.args[0].input.Item).toMatchObject({
      pk: "TURN#C-1",
      caseId: "C-1",
      expiresAt: Math.floor(T0 / 1000) + 30 * 86400,
    });
    ddb.on(QueryCommand).resolves({
      Items: [
        { role: "assistant", text: "b", at: T0 + 1 },
        { role: "user", text: "a", at: T0 },
      ],
    });
    expect((await store.recent("C-1", 20)).map((t) => t.text)).toEqual(["a", "b"]);
  });
});

describe("readEnv", () => {
  it("exige las variables de la infraestructura", () => {
    expect(() => readEnv({})).toThrow("CASES_TABLE");
    const env = Object.fromEntries(
      [
        "CASES_TABLE",
        "MESSAGES_TABLE",
        "DEDUP_TABLE",
        "DIRECTORY_TABLE",
        "CATALOG_TABLE",
        "CONFIG_TABLE",
        "MEDIA_BUCKET",
        "EVENT_BUS",
        "STATE_MACHINE_ARN",
        "WHATSAPP_SECRET_ID",
      ].map((k) => [k, "x"]),
    );
    expect(readEnv(env).CASES_TABLE).toBe("x");
  });
});
