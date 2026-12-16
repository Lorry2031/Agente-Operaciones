import { z } from "zod";
import type { InboundContent, InboundMessage } from "@lorry/domain";

/**
 * Parser del webhook de WhatsApp Cloud API. Esquema permisivo (passthrough): Meta agrega campos con
 * frecuencia y no queremos rechazar eventos por campos nuevos; solo exigimos lo que usamos.
 */

const MessageSchema = z.looseObject({
  from: z.string(),
  id: z.string(),
  timestamp: z.string(),
  type: z.string(),
  context: z.looseObject({ id: z.string().optional() }).optional(),
  text: z.looseObject({ body: z.string() }).optional(),
  image: z
    .looseObject({ id: z.string(), mime_type: z.string().optional(), caption: z.string().optional() })
    .optional(),
  audio: z.looseObject({ id: z.string(), mime_type: z.string().optional() }).optional(),
  location: z
    .looseObject({
      latitude: z.number(),
      longitude: z.number(),
      name: z.string().optional(),
      address: z.string().optional(),
    })
    .optional(),
  interactive: z
    .looseObject({
      type: z.string(),
      button_reply: z.looseObject({ id: z.string(), title: z.string().optional() }).optional(),
      list_reply: z.looseObject({ id: z.string(), title: z.string().optional() }).optional(),
    })
    .optional(),
  /** Respuesta rápida a un botón de plantilla. */
  button: z.looseObject({ payload: z.string(), text: z.string().optional() }).optional(),
});

const StatusSchema = z.looseObject({
  id: z.string(),
  status: z.string(),
  timestamp: z.string(),
  recipient_id: z.string(),
  errors: z.array(z.looseObject({ code: z.number().optional(), title: z.string().optional() })).optional(),
});

const WebhookSchema = z.looseObject({
  object: z.string(),
  entry: z.array(
    z.looseObject({
      changes: z.array(
        z.looseObject({
          field: z.string(),
          value: z.looseObject({
            metadata: z.looseObject({ phone_number_id: z.string() }).optional(),
            contacts: z
              .array(
                z.looseObject({ wa_id: z.string(), profile: z.looseObject({ name: z.string() }).optional() }),
              )
              .optional(),
            messages: z.array(MessageSchema).optional(),
            statuses: z.array(StatusSchema).optional(),
          }),
        }),
      ),
    }),
  ),
});

export interface DeliveryStatus {
  messageId: string;
  status: string;
  recipient: string;
  timestamp: number;
  errorCode?: number;
}

export interface ParsedWebhook {
  messages: InboundMessage[];
  statuses: DeliveryStatus[];
}

export class WebhookParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebhookParseError";
  }
}

function toContent(m: z.infer<typeof MessageSchema>): InboundContent {
  switch (m.type) {
    case "text":
      if (m.text) return { type: "text", text: m.text.body };
      break;
    case "image":
      if (m.image)
        return { type: "image", mediaId: m.image.id, mimeType: m.image.mime_type, caption: m.image.caption };
      break;
    case "audio":
      if (m.audio) return { type: "audio", mediaId: m.audio.id, mimeType: m.audio.mime_type };
      break;
    case "location":
      if (m.location)
        return {
          type: "location",
          lat: m.location.latitude,
          lng: m.location.longitude,
          name: m.location.name,
          address: m.location.address,
        };
      break;
    case "interactive": {
      const reply = m.interactive?.button_reply ?? m.interactive?.list_reply;
      if (reply) return { type: "interactive", replyId: reply.id, title: reply.title };
      break;
    }
    case "button":
      if (m.button) return { type: "interactive", replyId: m.button.payload, title: m.button.text };
      break;
  }
  return { type: "unsupported", rawType: m.type };
}

export function parseWhatsAppWebhook(body: unknown): ParsedWebhook {
  const parsed = WebhookSchema.safeParse(body);
  if (!parsed.success) throw new WebhookParseError(parsed.error.message);
  if (parsed.data.object !== "whatsapp_business_account") {
    throw new WebhookParseError(`objeto inesperado: ${parsed.data.object}`);
  }

  const messages: InboundMessage[] = [];
  const statuses: DeliveryStatus[] = [];

  for (const entry of parsed.data.entry) {
    for (const change of entry.changes) {
      if (change.field !== "messages") continue;
      const { value } = change;
      const names = new Map((value.contacts ?? []).map((c) => [c.wa_id, c.profile?.name]));
      for (const m of value.messages ?? []) {
        messages.push({
          channel: "whatsapp",
          messageId: m.id,
          from: m.from,
          to: value.metadata?.phone_number_id,
          timestamp: Number(m.timestamp) * 1000,
          profileName: names.get(m.from),
          replyTo: m.context?.id,
          content: toContent(m),
        });
      }
      for (const s of value.statuses ?? []) {
        statuses.push({
          messageId: s.id,
          status: s.status,
          recipient: s.recipient_id,
          timestamp: Number(s.timestamp) * 1000,
          errorCode: s.errors?.[0]?.code,
        });
      }
    }
  }
  return { messages, statuses };
}
