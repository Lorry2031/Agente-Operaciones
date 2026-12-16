import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { Logger } from "@aws-lambda-powertools/logger";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { S3Client } from "@aws-sdk/client-s3";
import { SQSClient } from "@aws-sdk/client-sqs";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { DynamoDedupStore, S3RawEventStore, SqsFifoQueue, cachedSecrets } from "./aws-adapters.js";
import { handleWebhook, type IngressDeps, type WebhookRequest } from "./webhook-handler.js";

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`falta la variable de entorno ${name}`);
  return v;
}

/** Traduce el evento de API Gateway HTTP API (payload v2) al request neutral. */
export function toWebhookRequest(event: APIGatewayProxyEventV2): WebhookRequest {
  const headers: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(event.headers ?? {})) headers[k.toLowerCase()] = v;
  const rawBody = event.body
    ? event.isBase64Encoded
      ? Buffer.from(event.body, "base64").toString("utf8")
      : event.body
    : "";
  return {
    method: event.requestContext.http.method,
    headers,
    query: event.queryStringParameters ?? {},
    rawBody,
  };
}

let deps: IngressDeps | undefined;

function buildDeps(): IngressDeps {
  const pt = new Logger({ serviceName: "ingress" });
  const logger = {
    info: (m: string, e?: Record<string, unknown>) => pt.info(m, e ?? {}),
    warn: (m: string, e?: Record<string, unknown>) => pt.warn(m, e ?? {}),
    error: (m: string, e?: Record<string, unknown>) => pt.error(m, e ?? {}),
  };
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  return {
    logger,
    secrets: cachedSecrets(new SecretsManagerClient({}), requireEnv("META_SECRET_ID")),
    dedup: new DynamoDedupStore(db, requireEnv("DEDUP_TABLE")),
    rawStore: new S3RawEventStore(new S3Client({}), requireEnv("RAW_BUCKET")),
    queue: new SqsFifoQueue(new SQSClient({}), requireEnv("INBOUND_QUEUE_URL")),
  };
}

export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> {
  deps ??= buildDeps();
  try {
    return await handleWebhook(toWebhookRequest(event), deps);
  } catch (e) {
    // 500: Meta reintentará con backoff. La deduplicación evita procesar dos veces.
    deps.logger.error("error no controlado en el webhook", { error: String(e) });
    return { statusCode: 500, body: JSON.stringify({ error: "internal" }) };
  }
}
