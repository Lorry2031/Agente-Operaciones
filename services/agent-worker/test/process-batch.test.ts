import { describe, expect, it, vi } from "vitest";
import type { SQSRecord } from "aws-lambda";
import { mockClient } from "aws-sdk-client-mock";
import { ConditionalCheckFailedException, DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";
import type { InboundMessage } from "@lorry/domain";
import { DynamoMessageStore, processBatch, type MessageStore } from "../src/index.js";

const msg = (id: string, from = "15550100001"): InboundMessage => ({
  channel: "whatsapp",
  messageId: id,
  from,
  timestamp: 1_765_900_000_000,
  content: { type: "text", text: "hola" },
});

const record = (body: unknown, group: string, id: string): SQSRecord =>
  ({
    messageId: id,
    body: typeof body === "string" ? body : JSON.stringify(body),
    attributes: { MessageGroupId: group },
  }) as unknown as SQSRecord;

const logger = { info: vi.fn(), error: vi.fn() };

describe("processBatch", () => {
  it("persiste todos los mensajes válidos", async () => {
    const store: MessageStore = { saveInbound: vi.fn(async () => true) };
    const r = await processBatch([record(msg("a"), "g1", "s1"), record(msg("b"), "g2", "s2")], {
      store,
      logger,
    });
    expect(r.batchItemFailures).toEqual([]);
    expect(store.saveInbound).toHaveBeenCalledTimes(2);
  });

  it("si falla un mensaje, reintenta también los siguientes del mismo grupo (orden FIFO)", async () => {
    const store: MessageStore = {
      saveInbound: vi.fn(async (m: InboundMessage) => {
        if (m.messageId === "a1") throw new Error("ddb");
        return true;
      }),
    };
    const r = await processBatch(
      [record(msg("a1"), "A", "s1"), record(msg("b1", "x"), "B", "s2"), record(msg("a2"), "A", "s3")],
      { store, logger },
    );
    expect(r.batchItemFailures).toEqual([{ itemIdentifier: "s1" }, { itemIdentifier: "s3" }]);
    expect(store.saveInbound).toHaveBeenCalledTimes(2);
  });

  it("descarta mensajes malformados sin bloquear el grupo", async () => {
    const store: MessageStore = { saveInbound: vi.fn(async () => true) };
    const r = await processBatch(
      [record("{x", "A", "s1"), record({ foo: 1 }, "A", "s2"), record(msg("ok"), "A", "s3")],
      { store, logger },
    );
    expect(r.batchItemFailures).toEqual([]);
    expect(store.saveInbound).toHaveBeenCalledOnce();
  });
});

describe("DynamoMessageStore", () => {
  const ddb = mockClient(DynamoDBDocumentClient);
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({ region: "us-east-1" }));

  it("guarda con claves de conversación y TTL de retención; reentrega → false", async () => {
    ddb.reset();
    ddb
      .on(PutCommand)
      .resolvesOnce({})
      .rejectsOnce(new ConditionalCheckFailedException({ message: "x", $metadata: {} }));
    const store = new DynamoMessageStore(db, "Messages", 365);
    expect(await store.saveInbound(msg("wamid.1"))).toBe(true);
    expect(await store.saveInbound(msg("wamid.1"))).toBe(false);
    expect(ddb.commandCalls(PutCommand)[0]!.args[0].input.Item).toMatchObject({
      pk: "CONV#15550100001",
      sk: "1765900000000#wamid.1",
      direction: "IN",
      expiresAt: 1_765_900_000 + 365 * 86400,
    });
  });

  it("propaga errores distintos a la condición", async () => {
    ddb.reset();
    ddb.on(PutCommand).rejects(new Error("boom"));
    await expect(new DynamoMessageStore(db, "Messages", 1).saveInbound(msg("x"))).rejects.toThrow("boom");
  });
});
