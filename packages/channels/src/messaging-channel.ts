/**
 * Puerto de mensajería. El agente y las acciones de Step Functions solo conocen esta interfaz;
 * WhatsApp Cloud API es un adaptador (ADR-0006). Cambiar de proveedor no toca el resto del sistema.
 */

export interface ReplyButton {
  /** ID que vuelve en el webhook al pulsar (máx. 256 caracteres). Nunca un task token: solo una referencia corta. */
  id: string;
  /** Texto visible (WhatsApp limita a 20 caracteres). */
  title: string;
}

export interface ListRow {
  id: string;
  title: string;
  description?: string;
}

export type OutboundMessage =
  | { type: "text"; text: string }
  | {
      /** Plantilla aprobada por Meta: obligatoria fuera de la ventana de 24 h. */
      type: "template";
      name: string;
      languageCode: string;
      bodyParams: string[];
      /** Payload por cada botón de respuesta rápida, en el orden de la plantilla. */
      quickReplyPayloads?: string[];
    }
  | { type: "buttons"; body: string; buttons: ReplyButton[]; footer?: string }
  | { type: "list"; body: string; buttonText: string; rows: ListRow[] }
  | { type: "location_request"; body: string }
  | { type: "image"; mediaUrl: string; caption?: string };

export type SendResult =
  | { status: "sent"; messageId: string }
  /** El guardián de destinatarios bloqueó el envío (entornos no productivos). */
  | { status: "blocked"; reason: string };

export interface DownloadedMedia {
  data: Uint8Array;
  mimeType: string;
}

export interface MessagingChannel {
  send(to: string, message: OutboundMessage): Promise<SendResult>;
  downloadMedia(mediaId: string): Promise<DownloadedMedia>;
}
