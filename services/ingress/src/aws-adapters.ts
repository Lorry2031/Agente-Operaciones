import { createHash } from "node:crypto";
import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { DeleteCommand, PutCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { SendMessageCommand, type SQSClient } from "@aws-sdk/client-sqs";
import { GetSecretValueCommand, type SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import type { InboundMessage } from "@lorry/domain";
import type { DedupStore, EventQueue, IngressSecrets, RawEventStore } from "./webhook-handler.js";

/** Deduplicación con PutItem condicional y TTL (7 días por defecto, más que la ventana de reintentos de Meta). */
export class DynamoDedupStore implements DedupStore {
  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly table: string,
    private readonly ttlSeconds = 7 * 24 * 3600,
    private readonly now: () => number = Date.now,
  ) {}

  async claim(messageId: string): Promise<boolean> {
    try {
      await this.db.send(
        new PutCommand({
          TableName: this.table,
          Item: { pk: `WA#${messageId}`, expiresAt: Math.floor(this.now() / 1000) + this.ttlSeconds },
          ConditionExpression: "attribute_not_exists(pk)",
        }),
      );
      return true;
    } catch (e) {
      if (e instanceof ConditionalCheckFailedException) return false;
      throw e;
    }
  }

  async release(messageId: string): Promise<void> {
    await this.db.send(new DeleteCommand({ TableName: this.table, Key: { pk: `WA#${messageId}` } }));
  }
}

export class S3RawEventStore implements RawEventStore {
  constructor(
    private readonly s3: S3Client,
    private readonly bucket: string,
  ) {}

  async put(key: string, body: string): Promise<void> {
    await this.s3.send(
      new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: "application/json" }),
    );
  }
}

export class SqsFifoQueue implements EventQueue {
  constructor(
    private readonly sqs: SQSClient,
    private readonly queueUrl: string,
  ) {}

  async enqueue(message: InboundMessage): Promise<void> {
    await this.sqs.send(
      new SendMessageCommand({
        QueueUrl: this.queueUrl,
        MessageBody: JSON.stringify(message),
        // Orden por conversación: todos los mensajes de un mismo teléfono en el mismo grupo.
        MessageGroupId: message.from,
        // Segunda barrera de idempotencia (ventana de 5 min de SQS); el id de Meta puede exceder 128 caracteres.
        MessageDeduplicationId: createHash("sha256").update(message.messageId).digest("hex"),
      }),
    );
  }
}

/**
 * Lee los secretos de Meta desde Secrets Manager con caché en memoria del contenedor Lambda.
 * El secreto es un JSON: { "appSecret": "...", "verifyToken": "..." }.
 */
export function cachedSecrets(sm: SecretsManagerClient, secretId: string, ttlMs = 5 * 60_000) {
  let cache: { value: IngressSecrets; expires: number } | undefined;
  return async (): Promise<IngressSecrets> => {
    if (cache && cache.expires > Date.now()) return cache.value;
    const res = await sm.send(new GetSecretValueCommand({ SecretId: secretId }));
    const parsed = JSON.parse(res.SecretString ?? "{}") as Partial<IngressSecrets>;
    if (!parsed.appSecret || !parsed.verifyToken) {
      throw new Error(`el secreto ${secretId} debe contener appSecret y verifyToken`);
    }
    cache = {
      value: { appSecret: parsed.appSecret, verifyToken: parsed.verifyToken },
      expires: Date.now() + ttlMs,
    };
    return cache.value;
  };
}
