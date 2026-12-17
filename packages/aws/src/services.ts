import { EventBridgeClient, PutEventsCommand } from "@aws-sdk/client-eventbridge";
import { GetObjectCommand, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import {
  ExecutionAlreadyExists,
  SendTaskSuccessCommand,
  StartExecutionCommand,
  type SFNClient,
} from "@aws-sdk/client-sfn";
import {
  GetTranscriptionJobCommand,
  StartTranscriptionJobCommand,
  type TranscribeClient,
} from "@aws-sdk/client-transcribe";
import { PutCommand, QueryCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type {
  CaseRecord,
  Logger,
  MediaStore,
  MetricEvent,
  MetricsPublisher,
  WakeScheduler,
} from "@lorry/engine";

/**
 * Despertador con Step Functions (ADR-0003, detalle en ADR-0011). Cada caso tiene una ejecución:
 * Decidir → esperar con task token hasta `wakeAt` → Decidir… Si un mensaje adelanta el próximo
 * despertar (o el caso termina), se libera el token para que la ejecución vuelva a decidir ya.
 */
export class StepFunctionsWakeScheduler implements WakeScheduler {
  constructor(
    private readonly sfn: SFNClient,
    private readonly stateMachineArn: string,
    private readonly logger: Logger,
  ) {}

  async schedule(record: CaseRecord, previousWakeAt: number | null): Promise<void> {
    if (previousWakeAt === null && record.version === 1) {
      try {
        await this.sfn.send(
          new StartExecutionCommand({
            stateMachineArn: this.stateMachineArn,
            name: record.caseId,
            input: JSON.stringify({ caseId: record.caseId }),
          }),
        );
      } catch (err) {
        if (!(err instanceof ExecutionAlreadyExists)) throw err;
      }
      return;
    }
    const earlier =
      record.wakeAt === null || (record.waitUntil !== undefined && record.wakeAt < record.waitUntil);
    if (!record.waitToken || !earlier) return;
    try {
      await this.sfn.send(
        new SendTaskSuccessCommand({
          taskToken: record.waitToken,
          output: JSON.stringify({ caseId: record.caseId }),
        }),
      );
    } catch (err) {
      // El token pudo vencer o usarse ya: la ejecución igual vuelve a decidir por su lado.
      this.logger.warn("no se pudo liberar la espera del caso", {
        caseId: record.caseId,
        error: String(err),
      });
    }
  }
}

/** Eventos del caso a EventBridge → Firehose → S3 (data lake para Power BI). */
export class EventBridgeMetrics implements MetricsPublisher {
  constructor(
    private readonly client: EventBridgeClient,
    private readonly busName: string,
    private readonly source = "lorry.operaciones",
  ) {}

  async publish(events: MetricEvent[]): Promise<void> {
    for (let i = 0; i < events.length; i += 10) {
      const chunk = events.slice(i, i + 10);
      const out = await this.client.send(
        new PutEventsCommand({
          Entries: chunk.map((e) => ({
            EventBusName: this.busName,
            Source: this.source,
            DetailType: e.type,
            Time: new Date(e.at),
            Detail: JSON.stringify(e),
          })),
        }),
      );
      if ((out.FailedEntryCount ?? 0) > 0)
        throw new Error(`EventBridge rechazó ${out.FailedEntryCount} eventos`);
    }
  }
}

const EXT: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "audio/ogg": "ogg",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/amr": "amr",
};

export function extensionFor(mimeType: string): string {
  return EXT[mimeType.split(";")[0]!.trim()] ?? "bin";
}

/** Fotos y audios en el bucket de medios, prefijo media/ (retención en el runbook). */
export class S3MediaStore implements MediaStore {
  constructor(
    private readonly s3: S3Client,
    private readonly bucket: string,
  ) {}

  async save(p: {
    caseId: string;
    kind: string;
    data: Uint8Array;
    mimeType: string;
    at: number;
  }): Promise<string> {
    const key = `media/${p.caseId}/${p.kind.toLowerCase()}-${p.at}-${Math.random().toString(36).slice(2, 8)}.${extensionFor(p.mimeType)}`;
    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: p.data,
        ContentType: p.mimeType,
        ServerSideEncryption: "AES256",
      }),
    );
    return key;
  }
}

/**
 * Audio → texto con Amazon Transcribe (trabajo por lotes, español). Más simple y robusto que el
 * streaming en Lambda; cuesta ~10-30 s de espera, aceptable para una nota de voz. Si no termina a
 * tiempo devuelve null y el agente pide que lo escriba.
 */
export class TranscribeTranscriber {
  constructor(
    private readonly client: TranscribeClient,
    private readonly s3: S3Client,
    private readonly bucket: string,
    private readonly options: {
      languageCode?: string;
      timeoutMs?: number;
      pollMs?: number;
      sleep?: (ms: number) => Promise<void>;
    } = {},
  ) {}

  async transcribe(audio: { data: Uint8Array; mimeType: string }): Promise<string | null> {
    const id = `lorry-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const ext = extensionFor(audio.mimeType);
    const inputKey = `media/audio/${id}.${ext}`;
    const outputKey = `media/transcripts/${id}.json`;
    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: inputKey,
        Body: audio.data,
        ContentType: audio.mimeType,
      }),
    );
    await this.client.send(
      new StartTranscriptionJobCommand({
        TranscriptionJobName: id,
        LanguageCode: (this.options.languageCode ?? "es-US") as "es-US",
        MediaFormat: (ext === "bin" ? "ogg" : ext) as "ogg",
        Media: { MediaFileUri: `s3://${this.bucket}/${inputKey}` },
        OutputBucketName: this.bucket,
        OutputKey: outputKey,
      }),
    );
    const sleep = this.options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    const deadline = Date.now() + (this.options.timeoutMs ?? 45_000);
    while (Date.now() < deadline) {
      await sleep(this.options.pollMs ?? 2_000);
      const job = await this.client.send(new GetTranscriptionJobCommand({ TranscriptionJobName: id }));
      const status = job.TranscriptionJob?.TranscriptionJobStatus;
      if (status === "FAILED") return null;
      if (status === "COMPLETED") {
        const out = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: outputKey }));
        const json = JSON.parse(await out.Body!.transformToString()) as {
          results?: { transcripts?: Array<{ transcript: string }> };
        };
        const text = json.results?.transcripts
          ?.map((t) => t.transcript)
          .join(" ")
          .trim();
        return text || null;
      }
    }
    return null;
  }
}

/** Turnos de la conversación con el conductor en la tabla Messages (`TURN#<caseId>`), con TTL. */
export class DynamoConversationStore {
  private seq = 0;

  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly table: string,
    private readonly retentionDays: number,
  ) {}

  async recent(
    caseId: string,
    limit: number,
  ): Promise<Array<{ role: "user" | "assistant"; text: string; at: number }>> {
    const out = await this.db.send(
      new QueryCommand({
        TableName: this.table,
        KeyConditionExpression: "pk = :p",
        ExpressionAttributeValues: { ":p": `TURN#${caseId}` },
        ScanIndexForward: false,
        Limit: limit,
      }),
    );
    return (out.Items ?? [])
      .map((i) => ({ role: i.role as "user" | "assistant", text: String(i.text), at: Number(i.at) }))
      .reverse();
  }

  async append(
    caseId: string,
    turn: { role: "user" | "assistant"; text: string; at: number },
  ): Promise<void> {
    await this.db.send(
      new PutCommand({
        TableName: this.table,
        Item: {
          pk: `TURN#${caseId}`,
          caseId,
          sk: `${String(turn.at).padStart(15, "0")}#${String(++this.seq).padStart(4, "0")}`,
          ...turn,
          expiresAt: Math.floor(turn.at / 1000) + this.retentionDays * 86400,
        },
      }),
    );
  }
}
