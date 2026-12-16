import { describe, expect, it } from "vitest";
import { WebhookParseError, parseWhatsAppWebhook } from "../src/index.js";
import { PHONE_NUMBER_ID, textMessage, webhookWith } from "./fixtures/meta-webhooks.js";

const base = { from: "573001112233", timestamp: "1765900000" };

describe("parseWhatsAppWebhook", () => {
  it("normaliza un texto con nombre de perfil y número receptor", () => {
    const { messages } = parseWhatsAppWebhook(webhookWith([textMessage()]));
    expect(messages).toEqual([
      {
        channel: "whatsapp",
        messageId: "wamid.TEXT1",
        from: "573001112233",
        to: PHONE_NUMBER_ID,
        timestamp: 1765900000000,
        profileName: "Conductor Prueba",
        replyTo: undefined,
        content: { type: "text", text: "Se me pinchó una llanta" },
      },
    ]);
  });

  it("normaliza imagen, audio, ubicación, botones, listas y respuestas de plantilla", () => {
    const { messages } = parseWhatsAppWebhook(
      webhookWith([
        {
          ...base,
          id: "m1",
          type: "image",
          image: { id: "MEDIA1", mime_type: "image/jpeg", caption: "llanta" },
        },
        {
          ...base,
          id: "m2",
          type: "audio",
          audio: { id: "MEDIA2", mime_type: "audio/ogg; codecs=opus", voice: true },
        },
        {
          ...base,
          id: "m3",
          type: "location",
          location: { latitude: 10.96, longitude: -74.78, name: "Vía 40" },
        },
        {
          ...base,
          id: "m4",
          type: "interactive",
          interactive: { type: "button_reply", button_reply: { id: "ORD:12:ACEPTAR", title: "Aceptar" } },
        },
        {
          ...base,
          id: "m5",
          type: "interactive",
          interactive: { type: "list_reply", list_reply: { id: "APR:7:OPT2" } },
        },
        {
          ...base,
          id: "m6",
          type: "button",
          button: { payload: "ORD:12:RECHAZAR", text: "Rechazar" },
          context: { id: "wamid.ORDEN" },
        },
        { ...base, id: "m7", type: "sticker", sticker: { id: "x" } },
      ]),
    );
    expect(messages.map((m) => m.content)).toEqual([
      { type: "image", mediaId: "MEDIA1", mimeType: "image/jpeg", caption: "llanta" },
      { type: "audio", mediaId: "MEDIA2", mimeType: "audio/ogg; codecs=opus" },
      { type: "location", lat: 10.96, lng: -74.78, name: "Vía 40", address: undefined },
      { type: "interactive", replyId: "ORD:12:ACEPTAR", title: "Aceptar" },
      { type: "interactive", replyId: "APR:7:OPT2", title: undefined },
      { type: "interactive", replyId: "ORD:12:RECHAZAR", title: "Rechazar" },
      { type: "unsupported", rawType: "sticker" },
    ]);
    expect(messages[5]!.replyTo).toBe("wamid.ORDEN");
  });

  it("marca como no soportado un tipo conocido sin su cuerpo", () => {
    const { messages } = parseWhatsAppWebhook(webhookWith([{ ...base, id: "m", type: "text" }]));
    expect(messages[0]!.content).toEqual({ type: "unsupported", rawType: "text" });
  });

  it("extrae estados de entrega", () => {
    const { messages, statuses } = parseWhatsAppWebhook(
      webhookWith(
        [],
        [
          {
            id: "wamid.OUT",
            status: "failed",
            timestamp: "1765900001",
            recipient_id: "573009998877",
            errors: [{ code: 131047 }],
          },
        ],
      ),
    );
    expect(messages).toEqual([]);
    expect(statuses).toEqual([
      {
        messageId: "wamid.OUT",
        status: "failed",
        recipient: "573009998877",
        timestamp: 1765900001000,
        errorCode: 131047,
      },
    ]);
  });

  it("ignora cambios que no son de mensajes", () => {
    const body = webhookWith([textMessage()]);
    body.entry[0]!.changes[0]!.field = "account_update";
    expect(parseWhatsAppWebhook(body).messages).toEqual([]);
  });

  it("rechaza payloads que no son de WhatsApp o están malformados", () => {
    expect(() => parseWhatsAppWebhook({ object: "page", entry: [] })).toThrow(WebhookParseError);
    expect(() => parseWhatsAppWebhook({ foo: 1 })).toThrow(WebhookParseError);
    expect(() => parseWhatsAppWebhook(null)).toThrow(WebhookParseError);
  });
});
