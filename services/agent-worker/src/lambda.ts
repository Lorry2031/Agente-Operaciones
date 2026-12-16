import type { SQSBatchResponse, SQSEvent } from "aws-lambda";
import { Logger } from "@aws-lambda-powertools/logger";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DynamoMessageStore } from "./message-store.js";
import { processBatch } from "./process-batch.js";

const pt = new Logger({ serviceName: "agent-worker" });
const logger = {
  info: (m: string, e?: Record<string, unknown>) => pt.info(m, e ?? {}),
  error: (m: string, e?: Record<string, unknown>) => pt.error(m, e ?? {}),
};
const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));

export async function handler(event: SQSEvent): Promise<SQSBatchResponse> {
  const table = process.env.MESSAGES_TABLE;
  if (!table) throw new Error("falta la variable de entorno MESSAGES_TABLE");
  const store = new DynamoMessageStore(db, table, Number(process.env.MESSAGE_RETENTION_DAYS ?? "365"));
  return processBatch(event.Records, { store, logger });
}
