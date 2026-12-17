import { describe, expect, it, vi } from "vitest";
import {
  WhatsAppApiError,
  WhatsAppCloudApiChannel,
  buildMessagePayload,
  sanitizeTemplateParam,
} from "../src/index.js";

function fakeFetch(
  responses: Array<{ status: number; body: unknown } | { status: number; bytes: Uint8Array }>,
) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const impl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const r = responses.shift()!;
    if ("bytes" in r) return new Response(r.bytes, { status: r.status });
    return new Response(JSON.stringify(r.body), { status: r.status });
  });
  return { impl: impl as unknown as typeof fetch, calls };
}

const config = { phoneNumberId: "PNID", accessToken: "TOKEN", graphApiVersion: "v23.0" };

describe("buildMessagePayload", () => {
  it("plantilla con parámetros y botones de respuesta rápida", () => {
    const p = buildMessagePayload("573001112233", {
      type: "template",
      name: "orden_aliado",
      languageCode: "es",
      bodyParams: ["123", "Pinchazo\nsencillo"],
      quickReplyPayloads: ["ORD:123:A", "ORD:123:R"],
    });
    expect(p).toMatchObject({
      to: "573001112233",
      type: "template",
      template: {
        name: "orden_aliado",
        language: { code: "es" },
        components: [
          {
            type: "body",
            parameters: [
              { type: "text", text: "123" },
              { type: "text", text: "Pinchazo sencillo" },
            ],
          },
          {
            type: "button",
            sub_type: "quick_reply",
            index: "0",
            parameters: [{ type: "payload", payload: "ORD:123:A" }],
          },
          {
            type: "button",
            sub_type: "quick_reply",
            index: "1",
            parameters: [{ type: "payload", payload: "ORD:123:R" }],
          },
        ],
      },
    });
  });

  it("botones interactivos recortan el título a 20 caracteres y validan cantidad", () => {
    const p = buildMessagePayload("1", {
      type: "buttons",
      body: "¿Apruebas?",
      buttons: [{ id: "a", title: "Aprobar opción número uno" }],
    }) as { interactive: { action: { buttons: { reply: { title: string } }[] } } };
    expect(p.interactive.action.buttons[0]!.reply.title).toHaveLength(20);
    expect(() => buildMessagePayload("1", { type: "buttons", body: "x", buttons: [] })).toThrow();
    const four = Array.from({ length: 4 }, (_, i) => ({ id: `${i}`, title: `${i}` }));
    expect(() => buildMessagePayload("1", { type: "buttons", body: "x", buttons: four })).toThrow();
  });

  it("lista, solicitud de ubicación, texto e imagen", () => {
    expect(
      buildMessagePayload("1", {
        type: "list",
        body: "b",
        buttonText: "Ver opciones",
        rows: [{ id: "r1", title: "Aliado A", description: "$80.000 · 25 min" }],
      }),
    ).toMatchObject({
      interactive: {
        type: "list",
        action: {
          button: "Ver opciones",
          sections: [{ rows: [{ id: "r1", title: "Aliado A", description: "$80.000 · 25 min" }] }],
        },
      },
    });
    expect(() => buildMessagePayload("1", { type: "list", body: "b", buttonText: "x", rows: [] })).toThrow();
    expect(buildMessagePayload("1", { type: "location_request", body: "Envía tu ubicación" })).toMatchObject({
      interactive: { type: "location_request_message", action: { name: "send_location" } },
    });
    expect(buildMessagePayload("1", { type: "text", text: "hola" })).toMatchObject({
      type: "text",
      text: { body: "hola", preview_url: false },
    });
    expect(
      buildMessagePayload("1", { type: "image", mediaUrl: "https://x/y.jpg", caption: "c" }),
    ).toMatchObject({ image: { link: "https://x/y.jpg", caption: "c" } });
  });

  it("sanea parámetros de plantilla según las reglas de Meta", () => {
    expect(sanitizeTemplateParam(" a\n\tb      c ")).toBe("a b   c");
  });
});

describe("WhatsAppCloudApiChannel", () => {
  it("envía al endpoint correcto con el token y devuelve el id", async () => {
    const f = fakeFetch([{ status: 200, body: { messages: [{ id: "wamid.OK" }] } }]);
    const ch = new WhatsAppCloudApiChannel({ ...config, fetchImpl: f.impl });
    await expect(ch.send("573001112233", { type: "text", text: "hola" })).resolves.toEqual({
      status: "sent",
      messageId: "wamid.OK",
    });
    expect(f.calls[0]!.url).toBe("https://graph.facebook.com/v23.0/PNID/messages");
    expect((f.calls[0]!.init!.headers as Record<string, string>).Authorization).toBe("Bearer TOKEN");
  });

  it("propaga errores de Meta con su código", async () => {
    const f = fakeFetch([
      { status: 400, body: { error: { message: "Re-engagement message", code: 131047 } } },
    ]);
    const ch = new WhatsAppCloudApiChannel({ ...config, fetchImpl: f.impl });
    await expect(ch.send("1", { type: "text", text: "x" })).rejects.toMatchObject({
      name: "WhatsAppApiError",
      httpStatus: 400,
      metaCode: 131047,
    });
  });

  it("descarga medios en dos pasos (resolver URL y bajar bytes)", async () => {
    const f = fakeFetch([
      { status: 200, body: { url: "https://lookaside.example/abc", mime_type: "image/jpeg" } },
      { status: 200, bytes: new Uint8Array([1, 2, 3]) },
    ]);
    const ch = new WhatsAppCloudApiChannel({ ...config, fetchImpl: f.impl });
    const media = await ch.downloadMedia("MEDIA1");
    expect(media.mimeType).toBe("image/jpeg");
    expect(Array.from(media.data)).toEqual([1, 2, 3]);
    expect(f.calls[1]!.url).toBe("https://lookaside.example/abc");
  });

  it("falla si no puede resolver o bajar el medio", async () => {
    const ch1 = new WhatsAppCloudApiChannel({
      ...config,
      fetchImpl: fakeFetch([{ status: 404, body: {} }]).impl,
    });
    await expect(ch1.downloadMedia("X")).rejects.toBeInstanceOf(WhatsAppApiError);
    const ch2 = new WhatsAppCloudApiChannel({
      ...config,
      fetchImpl: fakeFetch([
        { status: 200, body: { url: "u", mime_type: "m" } },
        { status: 500, body: {} },
      ]).impl,
    });
    await expect(ch2.downloadMedia("X")).rejects.toBeInstanceOf(WhatsAppApiError);
  });
});
