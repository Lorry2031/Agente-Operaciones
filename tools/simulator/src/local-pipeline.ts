import type { SQSRecord } from "aws-lambda";
import { signMetaPayload } from "@lorry/channels";
import type { Contact, InboundMessage } from "@lorry/domain";
import { processBatch, type MessageStore } from "@lorry/agent-worker";
import {
  InMemoryDedupStore,
  InMemoryQueue,
  InMemoryRawStore,
  handleWebhook,
  silentLogger,
  type WebhookResponse,
} from "@lorry/ingress";
import type { DirectoryProvider } from "@lorry/providers";
import { buildWebhook, type SimMessage } from "./meta-payload.js";

export const SIM_SECRETS = { appSecret: "simulador-app-secret", verifyToken: "simulador-verify-token" };

export interface DeliveryReport {
  response: WebhookResponse;
  /** Mensajes que el worker procesó en esta entrega, con el contacto identificado. */
  processed: Array<{ message: InboundMessage; contact: Contact }>;
}

/**
 * Pipeline completo en memoria: webhook firmado → ingreso (firma, crudo, dedup, cola) → worker.
 * Usa exactamente el mismo código que corre en Lambda, con adaptadores en memoria.
 */
export class LocalPipeline {
  readonly dedup = new InMemoryDedupStore();
  readonly rawStore = new InMemoryRawStore();
  readonly queue = new InMemoryQueue();
  readonly stored: InboundMessage[] = [];
  private drained = 0;

  private readonly processed = new Set<string>();

  /**
   * @param handle lo que hace el worker con cada mensaje nuevo (enrutador + agente). Sin él, el
   * pipeline solo valida, deduplica y persiste, como en la fase 0.
   */
  constructor(
    private readonly directory: DirectoryProvider,
    private readonly handle?: (message: InboundMessage) => Promise<void>,
  ) {}

  private readonly store: MessageStore = {
    saveInbound: async (m) => {
      if (this.stored.some((s) => s.messageId === m.messageId)) return false;
      this.stored.push(m);
      return true;
    },
    isProcessed: async (m) => this.processed.has(m.messageId),
    markProcessed: async (m) => {
      this.processed.add(m.messageId);
    },
  };

  async deliver(messages: SimMessage[], options: { tamper?: boolean } = {}): Promise<DeliveryReport> {
    const rawBody = buildWebhook(messages);
    const signature = signMetaPayload(options.tamper ? rawBody + " " : rawBody, SIM_SECRETS.appSecret);
    const response = await handleWebhook(
      { method: "POST", headers: { "x-hub-signature-256": signature }, query: {}, rawBody },
      {
        secrets: async () => SIM_SECRETS,
        dedup: this.dedup,
        rawStore: this.rawStore,
        queue: this.queue,
        logger: silentLogger,
      },
    );

    const pending = this.queue.messages.slice(this.drained);
    this.drained = this.queue.messages.length;
    const records = pending.map(
      (m, i) =>
        ({
          messageId: `sqs-${this.drained}-${i}`,
          body: JSON.stringify(m),
          attributes: { MessageGroupId: m.from },
        }) as unknown as SQSRecord,
    );
    await processBatch(records, {
      store: this.store,
      logger: silentLogger,
      ...(this.handle ? { handle: this.handle } : {}),
    });

    const processed = await Promise.all(
      pending.map(async (message) => ({
        message,
        contact: await this.directory.identifyContact(message.from),
      })),
    );
    return { response, processed };
  }
}

/** Envía un webhook firmado a un endpoint desplegado (staging). El secreto llega por variable de entorno. */
export async function deliverRemote(
  url: string,
  appSecret: string,
  messages: SimMessage[],
): Promise<{ status: number; body: string }> {
  const rawBody = buildWebhook(messages);
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-hub-signature-256": signMetaPayload(rawBody, appSecret),
    },
    body: rawBody,
  });
  return { status: res.status, body: await res.text() };
}
