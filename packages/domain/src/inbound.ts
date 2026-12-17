import { z } from "zod";

/**
 * Evento de entrada normalizado, independiente del proveedor (WhatsApp hoy, voz en la fase 3).
 * Es lo que el ingreso encola en SQS y lo que consume el agent-worker.
 */
export const InboundMessageSchema = z.object({
  channel: z.enum(["whatsapp", "voice", "simulator"]),
  /** ID único del proveedor; base de la idempotencia. */
  messageId: z.string().min(1),
  /** Teléfono E.164 sin "+". */
  from: z.string().min(1),
  /** Número de negocio que recibió el mensaje (phone_number_id de Meta). */
  to: z.string().optional(),
  /** Epoch en milisegundos. */
  timestamp: z.number().int(),
  profileName: z.string().optional(),
  /** ID del mensaje al que responde (contexto), útil para respuestas a órdenes. */
  replyTo: z.string().optional(),
  content: z.discriminatedUnion("type", [
    z.object({ type: z.literal("text"), text: z.string() }),
    z.object({
      type: z.literal("image"),
      mediaId: z.string(),
      mimeType: z.string().optional(),
      caption: z.string().optional(),
    }),
    z.object({ type: z.literal("audio"), mediaId: z.string(), mimeType: z.string().optional() }),
    z.object({
      type: z.literal("location"),
      lat: z.number(),
      lng: z.number(),
      name: z.string().optional(),
      address: z.string().optional(),
    }),
    /** Respuesta a botón o lista (aprobaciones, Aceptar/Rechazar). */
    z.object({ type: z.literal("interactive"), replyId: z.string(), title: z.string().optional() }),
    z.object({ type: z.literal("unsupported"), rawType: z.string() }),
  ]),
});

export type InboundMessage = z.infer<typeof InboundMessageSchema>;
export type InboundContent = InboundMessage["content"];
