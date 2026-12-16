import { describe, expect, it, vi } from "vitest";
import { signMetaPayload } from "@lorry/channels";
import {
  InMemoryDedupStore,
  InMemoryQueue,
  InMemoryRawStore,
  handleWebhook,
  rawEventKey,
  type IngressDeps,
  type WebhookRequest,
} from "../src/index.js";

const SECRETS = { appSecret: "secreto-app", verifyToken: "token-verificacion" };

function setup(overrides: { queue?: InMemoryQueue; rawStore?: InMemoryRawStore } = {}) {
  const deps = {
    secrets: async () => SECRETS,
    dedup: new InMemoryDedupStore(),
    rawStore: overrides.rawStore ?? new InMemoryRawStore(),
    queue: overrides.queue ?? new InMemoryQueue(),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    now: () => new Date("2026-12-16T15:04:05.123Z"),
  } satisfies IngressDeps;
  return deps;
}

function payload(messages: unknown[], statuses: unknown[] = []) {
  return JSON.stringify({
    object: "whatsapp_business_account",
    entry: [
      {
        id: "W",
        changes: [{ field: "messages", value: { metadata: { phone_number_id: "PN" }, messages, statuses } }],
      },
    ],
  });
}

const text = (id: string, from = "15550100001") => ({
  from,
  id,
  timestamp: "1765900000",
  type: "text",
  text: { body: "hola" },
});

function post(body: string, signature = signMetaPayload(body, SECRETS.appSecret)): WebhookRequest {
  return { method: "POST", headers: { "x-hub-signature-256": signature }, query: {}, rawBody: body };
}

describe("verificación de suscripción (GET)", () => {
  it("devuelve el challenge con el token correcto", async () => {
    const r = await handleWebhook(
      {
        method: "GET",
        headers: {},
        rawBody: "",
        query: { "hub.mode": "subscribe", "hub.verify_token": SECRETS.verifyToken, "hub.challenge": "12345" },
      },
      setup(),
    );
    expect(r).toMatchObject({ statusCode: 200, body: "12345" });
  });

  it("rechaza token incorrecto o modo distinto", async () => {
    const deps = setup();
    for (const query of [
      { "hub.mode": "subscribe", "hub.verify_token": "otro", "hub.challenge": "1" },
      { "hub.mode": "unsubscribe", "hub.verify_token": SECRETS.verifyToken, "hub.challenge": "1" },
      { "hub.mode": "subscribe", "hub.verify_token": SECRETS.verifyToken },
    ]) {
      expect((await handleWebhook({ method: "GET", headers: {}, rawBody: "", query }, deps)).statusCode).toBe(
        403,
      );
    }
  });
});

describe("recepción de mensajes (POST)", () => {
  it("guarda el crudo, encola y responde 200", async () => {
    const deps = setup();
    const body = payload([text("wamid.1"), text("wamid.2", "15550100002")]);
    const r = await handleWebhook(post(body), deps);
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.body)).toMatchObject({ received: 2, enqueued: 2, duplicates: 0 });
    expect(deps.queue.messages.map((m) => m.messageId)).toEqual(["wamid.1", "wamid.2"]);
    expect([...deps.rawStore.objects.values()]).toEqual([body]);
  });

  it("descarta duplicados del mismo webhook reintentado por Meta", async () => {
    const deps = setup();
    const body = payload([text("wamid.DUP")]);
    await handleWebhook(post(body), deps);
    const r = await handleWebhook(post(body), deps);
    expect(JSON.parse(r.body)).toMatchObject({ received: 1, enqueued: 0, duplicates: 1 });
    expect(deps.queue.messages).toHaveLength(1);
    // El crudo se guarda en ambos intentos (auditoría completa).
    expect(deps.rawStore.objects.size).toBe(1); // misma clave: mismo instante y mismo cuerpo
  });

  it("rechaza firma inválida sin persistir ni encolar", async () => {
    const deps = setup();
    const body = payload([text("wamid.1")]);
    expect((await handleWebhook(post(body, signMetaPayload(body, "falso")), deps)).statusCode).toBe(401);
    expect((await handleWebhook({ ...post(body), headers: {} }, deps)).statusCode).toBe(401);
    expect(deps.rawStore.objects.size).toBe(0);
    expect(deps.queue.messages).toHaveLength(0);
  });

  it("si encolar falla libera la deduplicación y propaga el error (Meta reintenta)", async () => {
    const queue = new InMemoryQueue();
    const enqueue = vi.spyOn(queue, "enqueue").mockRejectedValueOnce(new Error("SQS caído"));
    const deps = setup({ queue });
    const body = payload([text("wamid.RETRY")]);
    await expect(handleWebhook(post(body), deps)).rejects.toThrow("SQS caído");
    expect(deps.dedup.seen.has("wamid.RETRY")).toBe(false);
    // Reintento de Meta: ahora sí se procesa.
    const r = await handleWebhook(post(body), deps);
    expect(JSON.parse(r.body)).toMatchObject({ enqueued: 1 });
    expect(enqueue).toHaveBeenCalledTimes(2);
  });

  it("si S3 falla no encola nada", async () => {
    const rawStore = new InMemoryRawStore();
    vi.spyOn(rawStore, "put").mockRejectedValueOnce(new Error("S3 caído"));
    const deps = setup({ rawStore });
    await expect(handleWebhook(post(payload([text("wamid.1")])), deps)).rejects.toThrow("S3 caído");
    expect(deps.queue.messages).toHaveLength(0);
  });

  it("JSON inválido firmado → 400; forma desconocida firmada → 200 ignorado pero auditado", async () => {
    const deps = setup();
    expect((await handleWebhook(post("{no-json"), deps)).statusCode).toBe(400);
    const r = await handleWebhook(post(JSON.stringify({ object: "page", entry: [] })), deps);
    expect(JSON.parse(r.body)).toEqual({ ok: true, ignored: true });
    expect(deps.rawStore.objects.size).toBe(1);
    expect(deps.logger.error).toHaveBeenCalled();
  });

  it("registra entregas fallidas sin exponer el teléfono completo", async () => {
    const deps = setup();
    const body = payload(
      [],
      [
        {
          id: "wamid.OUT",
          status: "failed",
          timestamp: "1",
          recipient_id: "15550100001",
          errors: [{ code: 131026 }],
        },
      ],
    );
    const r = await handleWebhook(post(body), deps);
    expect(JSON.parse(r.body)).toMatchObject({ statuses: 1, received: 0 });
    const [, extra] = deps.logger.warn.mock.calls[0]!;
    expect(JSON.stringify(extra)).not.toContain("15550100001");
  });

  it("los logs de mensajes no contienen el teléfono completo", async () => {
    const deps = setup();
    await handleWebhook(post(payload([text("wamid.1")])), deps);
    expect(JSON.stringify(deps.logger.info.mock.calls)).not.toContain("15550100001");
  });

  it("responde 405 a otros métodos", async () => {
    expect(
      (await handleWebhook({ method: "PUT", headers: {}, query: {}, rawBody: "" }, setup())).statusCode,
    ).toBe(405);
  });
});

describe("rawEventKey", () => {
  it("particiona por fecha para el data lake", () => {
    expect(rawEventKey(new Date("2026-12-16T15:04:05.123Z"), "x")).toMatch(
      /^raw\/whatsapp\/year=2026\/month=12\/day=16\/2026-12-16T150405123Z-[0-9a-f]{16}\.json$/,
    );
  });
});
