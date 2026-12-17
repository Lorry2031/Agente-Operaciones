import type { DownloadedMedia, MessagingChannel, OutboundMessage, SendResult } from "../messaging-channel.js";

export interface CloudApiConfig {
  /** phone_number_id del número "Lorry Operaciones" (o del número de prueba de Meta). */
  phoneNumberId: string;
  /** Token de sistema; se lee de Secrets Manager, nunca del código. */
  accessToken: string;
  /** Versión de Graph API, configurable para seguir el calendario de deprecaciones de Meta. */
  graphApiVersion: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export class WhatsAppApiError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number,
    readonly metaCode?: number,
  ) {
    super(message);
    this.name = "WhatsAppApiError";
  }
}

/** Construye el cuerpo de /messages según el tipo. Exportado para pruebas. */
export function buildMessagePayload(to: string, message: OutboundMessage): Record<string, unknown> {
  const base = { messaging_product: "whatsapp", recipient_type: "individual", to };
  switch (message.type) {
    case "text":
      return { ...base, type: "text", text: { body: message.text, preview_url: false } };
    case "template": {
      const components: Record<string, unknown>[] = [];
      if (message.bodyParams.length > 0) {
        components.push({
          type: "body",
          parameters: message.bodyParams.map((text) => ({ type: "text", text: sanitizeTemplateParam(text) })),
        });
      }
      (message.quickReplyPayloads ?? []).forEach((payload, index) => {
        components.push({
          type: "button",
          sub_type: "quick_reply",
          index: String(index),
          parameters: [{ type: "payload", payload }],
        });
      });
      return {
        ...base,
        type: "template",
        template: { name: message.name, language: { code: message.languageCode }, components },
      };
    }
    case "buttons":
      if (message.buttons.length < 1 || message.buttons.length > 3) {
        throw new Error("WhatsApp admite entre 1 y 3 botones de respuesta");
      }
      return {
        ...base,
        type: "interactive",
        interactive: {
          type: "button",
          body: { text: message.body },
          ...(message.footer ? { footer: { text: message.footer } } : {}),
          action: {
            buttons: message.buttons.map((b) => ({
              type: "reply",
              reply: { id: b.id, title: b.title.slice(0, 20) },
            })),
          },
        },
      };
    case "list":
      if (message.rows.length < 1 || message.rows.length > 10) {
        throw new Error("WhatsApp admite entre 1 y 10 filas en una lista");
      }
      return {
        ...base,
        type: "interactive",
        interactive: {
          type: "list",
          body: { text: message.body },
          action: {
            button: message.buttonText.slice(0, 20),
            sections: [
              {
                title: "Opciones",
                rows: message.rows.map((r) => ({
                  id: r.id,
                  title: r.title.slice(0, 24),
                  ...(r.description ? { description: r.description.slice(0, 72) } : {}),
                })),
              },
            ],
          },
        },
      };
    case "location_request":
      return {
        ...base,
        type: "interactive",
        interactive: {
          type: "location_request_message",
          body: { text: message.body },
          action: { name: "send_location" },
        },
      };
    case "image":
      return { ...base, type: "image", image: { link: message.mediaUrl, caption: message.caption } };
  }
}

/**
 * Meta rechaza parámetros de plantilla con saltos de línea, tabulaciones o más de 4 espacios seguidos.
 */
export function sanitizeTemplateParam(text: string): string {
  return text
    .replace(/[\r\n\t]+/g, " ")
    .replace(/ {4,}/g, "   ")
    .trim();
}

export class WhatsAppCloudApiChannel implements MessagingChannel {
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;

  constructor(private readonly config: CloudApiConfig) {
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.baseUrl = `${config.baseUrl ?? "https://graph.facebook.com"}/${config.graphApiVersion}`;
  }

  async send(to: string, message: OutboundMessage): Promise<SendResult> {
    const res = await this.fetchImpl(`${this.baseUrl}/${this.config.phoneNumberId}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.config.accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify(buildMessagePayload(to, message)),
    });
    const json = (await res.json().catch(() => ({}))) as {
      messages?: { id: string }[];
      error?: { message?: string; code?: number };
    };
    if (!res.ok || !json.messages?.[0]?.id) {
      throw new WhatsAppApiError(json.error?.message ?? `HTTP ${res.status}`, res.status, json.error?.code);
    }
    return { status: "sent", messageId: json.messages[0].id };
  }

  async downloadMedia(mediaId: string): Promise<DownloadedMedia> {
    const auth = { Authorization: `Bearer ${this.config.accessToken}` };
    const meta = await this.fetchImpl(`${this.baseUrl}/${mediaId}`, { headers: auth });
    if (!meta.ok) throw new WhatsAppApiError(`no se pudo resolver el medio ${mediaId}`, meta.status);
    const { url, mime_type } = (await meta.json()) as { url: string; mime_type: string };
    const file = await this.fetchImpl(url, { headers: auth });
    if (!file.ok) throw new WhatsAppApiError(`no se pudo descargar el medio ${mediaId}`, file.status);
    return { data: new Uint8Array(await file.arrayBuffer()), mimeType: mime_type };
  }
}
