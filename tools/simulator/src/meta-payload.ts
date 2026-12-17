/**
 * Construye webhooks con la forma exacta de WhatsApp Cloud API, para simular a cualquier actor
 * (conductor, carro taller, aliado, coordinador) sin teléfonos reales.
 */
export type SimContent =
  | { type: "text"; text: string }
  | { type: "location"; lat: number; lng: number; name?: string }
  | { type: "image"; mediaId: string; caption?: string }
  | { type: "audio"; mediaId: string }
  | { type: "button"; payload: string; text?: string }
  | { type: "interactive"; id: string; title?: string };

export interface SimMessage {
  from: string;
  id: string;
  /** Epoch en segundos. */
  timestamp: number;
  content: SimContent;
  profileName?: string;
  replyTo?: string;
}

export const SIM_PHONE_NUMBER_ID = "100000000000001";

function messageBody(m: SimMessage): Record<string, unknown> {
  const base: Record<string, unknown> = { from: m.from, id: m.id, timestamp: String(m.timestamp) };
  if (m.replyTo) base.context = { id: m.replyTo };
  const c = m.content;
  switch (c.type) {
    case "text":
      return { ...base, type: "text", text: { body: c.text } };
    case "location":
      return { ...base, type: "location", location: { latitude: c.lat, longitude: c.lng, name: c.name } };
    case "image":
      return {
        ...base,
        type: "image",
        image: { id: c.mediaId, mime_type: "image/jpeg", caption: c.caption },
      };
    case "audio":
      return {
        ...base,
        type: "audio",
        audio: { id: c.mediaId, mime_type: "audio/ogg; codecs=opus", voice: true },
      };
    case "button":
      return { ...base, type: "button", button: { payload: c.payload, text: c.text ?? c.payload } };
    case "interactive":
      return {
        ...base,
        type: "interactive",
        interactive: { type: "button_reply", button_reply: { id: c.id, title: c.title ?? c.id } },
      };
  }
}

export function buildWebhook(messages: SimMessage[]): string {
  return JSON.stringify({
    object: "whatsapp_business_account",
    entry: [
      {
        id: "SIM_WABA",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { display_phone_number: "15550000000", phone_number_id: SIM_PHONE_NUMBER_ID },
              contacts: messages.map((m) => ({
                wa_id: m.from,
                profile: { name: m.profileName ?? "Simulador" },
              })),
              messages: messages.map(messageBody),
            },
          },
        ],
      },
    ],
  });
}

let seq = 0;
export function newMessageId(): string {
  return `wamid.SIM.${Date.now().toString(36)}.${(++seq).toString(36)}`;
}
