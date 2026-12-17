import { Logger as PowertoolsLogger } from "@aws-lambda-powertools/logger";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { EventBridgeClient } from "@aws-sdk/client-eventbridge";
import { S3Client } from "@aws-sdk/client-s3";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { SFNClient } from "@aws-sdk/client-sfn";
import { TranscribeClient } from "@aws-sdk/client-transcribe";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import {
  GuardedMessagingChannel,
  NoopVoiceChannel,
  WhatsAppCloudApiChannel,
  parseOutboundMode,
  type DownloadedMedia,
  type MessagingChannel,
  type OutboundMessage,
  type SendResult,
} from "@lorry/channels";
import { redactPhone } from "@lorry/domain";
import { CaseEngine, InboundRouter, type Logger } from "@lorry/engine";
import { DynamoDirectory, HaversineEtaProvider } from "@lorry/providers";
import {
  DynamoCaseRepository,
  DynamoConfigSource,
  DynamoContactActivity,
  DynamoParticipantIndex,
} from "./dynamo.js";
import {
  DynamoConversationStore,
  EventBridgeMetrics,
  S3MediaStore,
  StepFunctionsWakeScheduler,
  TranscribeTranscriber,
} from "./services.js";

/** Variables de entorno que define la infraestructura (infra/lib/workflow-stack.ts). */
export interface AwsEnv {
  CASES_TABLE: string;
  MESSAGES_TABLE: string;
  DEDUP_TABLE: string;
  DIRECTORY_TABLE: string;
  CATALOG_TABLE: string;
  CONFIG_TABLE: string;
  MEDIA_BUCKET: string;
  EVENT_BUS: string;
  STATE_MACHINE_ARN: string;
  WHATSAPP_SECRET_ID: string;
  OUTBOUND_MODE?: string;
  /** Números de prueba separados por coma (modo allowlist). */
  OUTBOUND_ALLOWLIST?: string;
  GRAPH_API_VERSION?: string;
  MESSAGE_RETENTION_DAYS?: string;
}

export function readEnv(env: NodeJS.ProcessEnv = process.env): AwsEnv {
  const required = [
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
  ] as const;
  const missing = required.filter((k) => !env[k]);
  if (missing.length > 0) throw new Error(`faltan variables de entorno: ${missing.join(", ")}`);
  return env as unknown as AwsEnv;
}

export function powertoolsLogger(serviceName: string): Logger {
  const pt = new PowertoolsLogger({ serviceName });
  return {
    info: (m, e) => pt.info(m, e ?? {}),
    warn: (m, e) => pt.warn(m, e ?? {}),
    error: (m, e) => pt.error(m, e ?? {}),
  };
}

/**
 * Canal de WhatsApp que carga el token de Secrets Manager en el primer uso (y lo refresca cada
 * 5 min), envuelto en el guardián de destinatarios: fuera de producción solo números de prueba.
 */
class LazyWhatsAppChannel implements MessagingChannel {
  private cache: { channel: WhatsAppCloudApiChannel; expires: number } | undefined;

  constructor(
    private readonly sm: SecretsManagerClient,
    private readonly secretId: string,
    private readonly graphApiVersion: string,
  ) {}

  private async inner(): Promise<WhatsAppCloudApiChannel> {
    if (this.cache && this.cache.expires > Date.now()) return this.cache.channel;
    const res = await this.sm.send(new GetSecretValueCommand({ SecretId: this.secretId }));
    const s = JSON.parse(res.SecretString ?? "{}") as { accessToken?: string; phoneNumberId?: string };
    if (!s.accessToken || !s.phoneNumberId || s.accessToken.startsWith("REEMPLAZAR")) {
      throw new Error(`el secreto ${this.secretId} debe tener accessToken y phoneNumberId reales`);
    }
    const channel = new WhatsAppCloudApiChannel({
      accessToken: s.accessToken,
      phoneNumberId: s.phoneNumberId,
      graphApiVersion: this.graphApiVersion,
    });
    this.cache = { channel, expires: Date.now() + 5 * 60_000 };
    return channel;
  }

  async send(to: string, message: OutboundMessage): Promise<SendResult> {
    return (await this.inner()).send(to, message);
  }

  async downloadMedia(mediaId: string): Promise<DownloadedMedia> {
    return (await this.inner()).downloadMedia(mediaId);
  }
}

/** Arma el sistema completo con adaptadores AWS. Se llama una vez por contenedor de Lambda. */
export function createAwsSystem(env: AwsEnv, logger: Logger) {
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
    marshallOptions: { removeUndefinedValues: true, convertClassInstanceToMap: true },
  });
  const s3 = new S3Client({});
  const repo = new DynamoCaseRepository(db, env.CASES_TABLE);
  const activity = new DynamoContactActivity(db, env.DEDUP_TABLE);
  const participants = new DynamoParticipantIndex(db, env.CASES_TABLE);
  const config = new DynamoConfigSource(db, env.CONFIG_TABLE, logger);
  const directory = new DynamoDirectory(db, {
    directoryTable: env.DIRECTORY_TABLE,
    catalogTable: env.CATALOG_TABLE,
  });
  // ETA: línea recta mientras se aprueba la API de rutas (ADR-0008, pendiente).
  const eta = new HaversineEtaProvider();
  const media = new S3MediaStore(s3, env.MEDIA_BUCKET);
  const metrics = new EventBridgeMetrics(new EventBridgeClient({}), env.EVENT_BUS);
  const scheduler = new StepFunctionsWakeScheduler(new SFNClient({}), env.STATE_MACHINE_ARN, logger);
  const whatsapp = new LazyWhatsAppChannel(
    new SecretsManagerClient({}),
    env.WHATSAPP_SECRET_ID,
    env.GRAPH_API_VERSION ?? "v23.0",
  );
  const channel = new GuardedMessagingChannel(whatsapp, {
    mode: parseOutboundMode(env.OUTBOUND_MODE),
    allowlist: (env.OUTBOUND_ALLOWLIST ?? "")
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean),
    onBlocked: (to, message, reason) =>
      logger.info("envío no realizado", { to: redactPhone(to), type: message.type, reason }),
  });
  const now = () => Date.now();
  const engine = new CaseEngine({
    repo,
    channel,
    voice: new NoopVoiceChannel(),
    activity,
    participants,
    scheduler,
    metrics,
    config,
    directory,
    eta,
    now,
    logger,
  });
  const router = new InboundRouter({
    engine,
    repo,
    participants,
    activity,
    channel,
    media,
    eta,
    now,
    logger,
  });
  const conversations = new DynamoConversationStore(
    db,
    env.MESSAGES_TABLE,
    Number(env.MESSAGE_RETENTION_DAYS ?? "365"),
  );
  const transcriber = new TranscribeTranscriber(new TranscribeClient({}), s3, env.MEDIA_BUCKET);
  return { db, repo, engine, router, directory, channel, media, conversations, transcriber, config, now };
}
