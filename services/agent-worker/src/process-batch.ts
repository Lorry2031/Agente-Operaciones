import type { SQSBatchResponse, SQSRecord } from "aws-lambda";
import { InboundMessageSchema, redactPhone } from "@lorry/domain";
import type { MessageStore } from "./message-store.js";

export interface WorkerLogger {
  info(message: string, extra?: Record<string, unknown>): void;
  error(message: string, extra?: Record<string, unknown>): void;
}

/**
 * Fase 0: valida y persiste cada mensaje. En la fase 1 aquí se carga el caso, se llama a Claude con
 * tools y se ejecutan las decisiones del motor de reglas.
 *
 * Con SQS FIFO, si un mensaje falla hay que reportarlo y también todos los siguientes del mismo grupo,
 * para no procesar una conversación fuera de orden.
 */
export async function processBatch(
  records: SQSRecord[],
  deps: { store: MessageStore; logger: WorkerLogger },
): Promise<SQSBatchResponse> {
  const failedGroups = new Set<string>();
  const batchItemFailures: SQSBatchResponse["batchItemFailures"] = [];

  for (const record of records) {
    const group = record.attributes.MessageGroupId ?? "";
    if (failedGroups.has(group)) {
      batchItemFailures.push({ itemIdentifier: record.messageId });
      continue;
    }
    const parsed = InboundMessageSchema.safeParse(safeJson(record.body));
    if (!parsed.success) {
      // Un mensaje malformado nunca se va a arreglar con reintentos: se registra y se descarta
      // (el crudo sigue en S3). No bloquea la conversación.
      deps.logger.error("mensaje de la cola con formato inválido; se descarta", {
        sqsMessageId: record.messageId,
      });
      continue;
    }
    try {
      const isNew = await deps.store.saveInbound(parsed.data);
      deps.logger.info(isNew ? "mensaje persistido" : "mensaje ya persistido (reentrega)", {
        messageId: parsed.data.messageId,
        from: redactPhone(parsed.data.from),
        type: parsed.data.content.type,
      });
    } catch (e) {
      failedGroups.add(group);
      batchItemFailures.push({ itemIdentifier: record.messageId });
      deps.logger.error("fallo al procesar mensaje", { messageId: parsed.data.messageId, error: String(e) });
    }
  }
  return { batchItemFailures };
}

function safeJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}
