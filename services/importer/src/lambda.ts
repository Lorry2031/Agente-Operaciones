import type { S3Event } from "aws-lambda";
import { Logger } from "@aws-lambda-powertools/logger";
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DynamoDirectoryWriter, type EntityKind, type EntityTypeMap } from "@lorry/providers";
import { reportKey, runImport, type EntityWriter } from "./run-import.js";

const logger = new Logger({ serviceName: "importer" });
const s3 = new S3Client({});
const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`falta la variable de entorno ${name}`);
  return v;
}

export async function handler(event: S3Event): Promise<void> {
  const dynamoWriter = new DynamoDirectoryWriter(db, {
    directoryTable: requireEnv("DIRECTORY_TABLE"),
    catalogTable: requireEnv("CATALOG_TABLE"),
  });
  const writer: EntityWriter = {
    replaceEntity: (kind, records, batch, options) =>
      dynamoWriter.replaceEntity(kind as EntityKind, records as EntityTypeMap[EntityKind][], batch, options),
  };

  for (const record of event.Records) {
    const bucket = record.s3.bucket.name;
    const key = decodeURIComponent(record.s3.object.key.replace(/\+/g, " "));
    const obj = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    const csv = (await obj.Body?.transformToString("utf-8")) ?? "";
    const importBatch = `${new Date().toISOString().replace(/[:.]/g, "")}-${record.s3.object.sequencer ?? "0"}`;

    const report = await runImport({ key, csv, importBatch, writer });
    await s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: reportKey(report),
        Body: JSON.stringify(report, null, 2),
        ContentType: "application/json",
      }),
    );
    const level = report.errors.length > 0 ? "warn" : "info";
    logger[level]("importación terminada", {
      kind: report.kind,
      totalRows: report.totalRows,
      validRows: report.validRows,
      errors: report.errors.length,
      written: report.written,
      pruned: report.pruned,
    });
  }
}
