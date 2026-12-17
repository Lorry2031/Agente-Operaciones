import { beforeEach, describe, expect, it } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { ConditionalCheckFailedException, DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DeleteCommand, DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { DynamoDedupStore, S3RawEventStore, SqsFifoQueue, cachedSecrets } from "../src/aws-adapters.js";
import { toWebhookRequest } from "../src/lambda.js";

const ddb = mockClient(DynamoDBDocumentClient);
const s3 = mockClient(S3Client);
const sqs = mockClient(SQSClient);
const sm = mockClient(SecretsManagerClient);

beforeEach(() => {
  ddb.reset();
  s3.reset();
  sqs.reset();
  sm.reset();
});

describe("DynamoDedupStore", () => {
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({ region: "us-east-1" }));

  it("reserva con escritura condicional y TTL", async () => {
    ddb.on(PutCommand).resolves({});
    const store = new DynamoDedupStore(db, "Dedup", 100, () => 1_000_000);
    expect(await store.claim("wamid.1")).toBe(true);
    expect(ddb.commandCalls(PutCommand)[0]!.args[0].input).toMatchObject({
      Item: { pk: "WA#wamid.1", expiresAt: 1100 },
      ConditionExpression: "attribute_not_exists(pk)",
    });
  });

  it("devuelve false si ya existe y propaga otros errores", async () => {
    const store = new DynamoDedupStore(db, "Dedup");
    ddb
      .on(PutCommand)
      .rejectsOnce(new ConditionalCheckFailedException({ message: "x", $metadata: {} }))
      .rejectsOnce(new Error("throttled"));
    expect(await store.claim("wamid.1")).toBe(false);
    await expect(store.claim("wamid.2")).rejects.toThrow("throttled");
  });

  it("libera con DeleteItem", async () => {
    ddb.on(DeleteCommand).resolves({});
    await new DynamoDedupStore(db, "Dedup").release("wamid.1");
    expect(ddb.commandCalls(DeleteCommand)[0]!.args[0].input.Key).toEqual({ pk: "WA#wamid.1" });
  });
});

describe("SqsFifoQueue", () => {
  it("agrupa por teléfono y deduplica por hash del message_id", async () => {
    sqs.on(SendMessageCommand).resolves({});
    await new SqsFifoQueue(new SQSClient({ region: "us-east-1" }), "https://q.fifo").enqueue({
      channel: "whatsapp",
      messageId: "wamid.ABC",
      from: "15550100001",
      timestamp: 1,
      content: { type: "text", text: "hola" },
    });
    const input = sqs.commandCalls(SendMessageCommand)[0]!.args[0].input;
    expect(input.MessageGroupId).toBe("15550100001");
    expect(input.MessageDeduplicationId).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.parse(input.MessageBody!).messageId).toBe("wamid.ABC");
  });
});

describe("S3RawEventStore", () => {
  it("escribe el cuerpo como JSON", async () => {
    s3.on(PutObjectCommand).resolves({});
    await new S3RawEventStore(new S3Client({ region: "us-east-1" }), "raw-bucket").put("k", "{}");
    expect(s3.commandCalls(PutObjectCommand)[0]!.args[0].input).toMatchObject({
      Bucket: "raw-bucket",
      Key: "k",
      ContentType: "application/json",
    });
  });
});

describe("cachedSecrets", () => {
  it("lee una vez y usa la caché", async () => {
    sm.on(GetSecretValueCommand).resolves({
      SecretString: JSON.stringify({ appSecret: "a", verifyToken: "v" }),
    });
    const get = cachedSecrets(new SecretsManagerClient({ region: "us-east-1" }), "meta");
    expect(await get()).toEqual({ appSecret: "a", verifyToken: "v" });
    await get();
    expect(sm.commandCalls(GetSecretValueCommand)).toHaveLength(1);
  });

  it("falla si el secreto está incompleto", async () => {
    sm.on(GetSecretValueCommand).resolves({ SecretString: JSON.stringify({ appSecret: "a" }) });
    await expect(cachedSecrets(new SecretsManagerClient({ region: "us-east-1" }), "meta")()).rejects.toThrow(
      "verifyToken",
    );
  });
});

describe("toWebhookRequest", () => {
  it("normaliza cabeceras y decodifica base64", () => {
    const event = {
      requestContext: { http: { method: "POST" } },
      headers: { "X-Hub-Signature-256": "sha256=abc" },
      body: Buffer.from('{"a":1}').toString("base64"),
      isBase64Encoded: true,
    } as unknown as APIGatewayProxyEventV2;
    expect(toWebhookRequest(event)).toEqual({
      method: "POST",
      headers: { "x-hub-signature-256": "sha256=abc" },
      query: {},
      rawBody: '{"a":1}',
    });
  });
});
