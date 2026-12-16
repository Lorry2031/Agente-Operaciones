import { createHash } from "node:crypto";
import { WebhookParseError, parseWhatsAppWebhook, verifyMetaSignature } from "@lorry/channels";
import { redactPhone, type InboundMessage } from "@lorry/domain";

/**
 * Lógica del webhook de entrada, sin dependencias de AWS (ADR-0004). El adaptador Lambda
 * (lambda.ts) solo traduce el evento de API Gateway y construye los puertos reales.
 *
 * Responsabilidades, en orden:
 *   1. Verificar la firma de Meta sobre el cuerpo crudo (si falla: 401, nada se persiste).
 *   2. Guardar el evento crudo en S3 (auditoría y reprocesamiento).
 *   3. Deduplicar por message_id con escritura condicional (la dedup de SQS FIFO dura solo 5 min).
 *   4. Encolar en SQS FIFO con MessageGroupId = teléfono, para procesar cada conversación en orden.
 * Debe responder en < 1 s: no llama a Claude ni a Meta.
 */

export interface WebhookRequest {
  method: string;
  /** Cabeceras con nombre en minúsculas. */
  headers: Record<string, string | undefined>;
  query: Record<string, string | undefined>;
  rawBody: string;
}

export interface WebhookResponse {
  statusCode: number;
  body: string;
  headers?: Record<string, string>;
}

export interface IngressSecrets {
  appSecret: string;
  verifyToken: string;
}

export interface DedupStore {
  /** true si el id es nuevo (y queda reservado); false si ya se había visto. */
  claim(messageId: string): Promise<boolean>;
  /** Libera la reserva si el encolado falló, para que el reintento de Meta lo procese. */
  release(messageId: string): Promise<void>;
}

export interface RawEventStore {
  put(key: string, body: string): Promise<void>;
}

export interface EventQueue {
  enqueue(message: InboundMessage): Promise<void>;
}

export interface Logger {
  info(message: string, extra?: Record<string, unknown>): void;
  warn(message: string, extra?: Record<string, unknown>): void;
  error(message: string, extra?: Record<string, unknown>): void;
}

export interface IngressDeps {
  secrets: () => Promise<IngressSecrets>;
  dedup: DedupStore;
  rawStore: RawEventStore;
  queue: EventQueue;
  logger: Logger;
  now?: () => Date;
}

export interface IngressSummary {
  received: number;
  enqueued: number;
  duplicates: number;
  statuses: number;
}

const json = (statusCode: number, body: unknown): WebhookResponse => ({
  statusCode,
  body: JSON.stringify(body),
  headers: { "content-type": "application/json" },
});

/** Clave S3 particionada por fecha (apta para consultas con Athena/data lake). */
export function rawEventKey(receivedAt: Date, rawBody: string): string {
  const iso = receivedAt.toISOString();
  const [date] = iso.split("T");
  const [y, m, d] = date!.split("-");
  const digest = createHash("sha256").update(rawBody).digest("hex").slice(0, 16);
  return `raw/whatsapp/year=${y}/month=${m}/day=${d}/${iso.replace(/[:.]/g, "")}-${digest}.json`;
}

export async function handleWebhook(req: WebhookRequest, deps: IngressDeps): Promise<WebhookResponse> {
  const method = req.method.toUpperCase();
  if (method === "GET") return verifySubscription(req, deps);
  if (method !== "POST") return json(405, { error: "method not allowed" });

  const { appSecret } = await deps.secrets();
  if (!verifyMetaSignature(req.rawBody, req.headers["x-hub-signature-256"], appSecret)) {
    deps.logger.warn("webhook con firma inválida");
    return json(401, { error: "invalid signature" });
  }

  let body: unknown;
  try {
    body = JSON.parse(req.rawBody);
  } catch {
    deps.logger.warn("webhook firmado con JSON inválido");
    return json(400, { error: "invalid json" });
  }

  // Si S3 falla devolvemos 500 y Meta reintenta: nunca procesamos algo que no quedó auditado.
  await deps.rawStore.put(rawEventKey((deps.now ?? (() => new Date()))(), req.rawBody), req.rawBody);

  let parsed;
  try {
    parsed = parseWhatsAppWebhook(body);
  } catch (e) {
    if (e instanceof WebhookParseError) {
      // Firmado pero con forma inesperada: ya está en S3 para revisión; 200 para que Meta no reintente.
      deps.logger.error("webhook con formato no reconocido", { reason: e.message });
      return json(200, { ok: true, ignored: true });
    }
    throw e;
  }

  const summary: IngressSummary = {
    received: parsed.messages.length,
    enqueued: 0,
    duplicates: 0,
    statuses: parsed.statuses.length,
  };

  for (const message of parsed.messages) {
    const log = { messageId: message.messageId, from: redactPhone(message.from), type: message.content.type };
    if (!(await deps.dedup.claim(message.messageId))) {
      summary.duplicates++;
      deps.logger.info("mensaje duplicado descartado", log);
      continue;
    }
    try {
      await deps.queue.enqueue(message);
      summary.enqueued++;
      deps.logger.info("mensaje encolado", log);
    } catch (e) {
      await deps.dedup.release(message.messageId);
      deps.logger.error("fallo al encolar; se libera la deduplicación para el reintento", {
        ...log,
        error: String(e),
      });
      throw e;
    }
  }

  for (const s of parsed.statuses) {
    if (s.status === "failed") {
      deps.logger.warn("entrega fallida reportada por Meta", {
        messageId: s.messageId,
        recipient: redactPhone(s.recipient),
        errorCode: s.errorCode,
      });
    }
  }

  return json(200, { ok: true, ...summary });
}

/** Handshake de suscripción de Meta (GET con hub.mode, hub.verify_token y hub.challenge). */
async function verifySubscription(req: WebhookRequest, deps: IngressDeps): Promise<WebhookResponse> {
  const { verifyToken } = await deps.secrets();
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];
  if (mode === "subscribe" && verifyToken && token === verifyToken && challenge) {
    return { statusCode: 200, body: challenge, headers: { "content-type": "text/plain" } };
  }
  deps.logger.warn("verificación de suscripción rechazada");
  return json(403, { error: "forbidden" });
}
