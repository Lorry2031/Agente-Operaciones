import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type Anthropic from "@anthropic-ai/sdk";
import type { SQSRecord } from "aws-lambda";
import {
  ConversationAgent,
  InMemoryConversationStore,
  ScriptedLlm,
  processBatch,
  textBlock,
  toolUse,
  type LlmRequest,
  type MessageStore,
} from "@lorry/agent-worker";
import type { OutboundMessage } from "@lorry/channels";
import type { InboundMessage } from "@lorry/domain";
import { createLocalSystem, type LocalSystem } from "@lorry/engine";
import { InMemoryDirectory, isEntityKind, snapshotFromCsv, type EntityKind } from "@lorry/providers";

const FIXTURES = fileURLToPath(new URL("../../simulator/fixtures/directorio", import.meta.url));

/** Números de prueba del directorio de demostración (tools/simulator/fixtures). */
export const PHONES = {
  DRIVER: "15550100001",
  CT1: "15550100101",
  CT2: "15550100102",
  AL1: "15550100201",
  AL2: "15550100202",
  COORD1: "15550100301",
  COORD2: "15550100302",
  DIRECTOR: "15550100309",
  UNKNOWN_DRIVER: "15550109999",
} as const;

export const SEC = 1000;
export const MIN = 60 * SEC;

export function fixtureDirectory(): InMemoryDirectory {
  const files: Partial<Record<EntityKind, string>> = {};
  for (const name of readdirSync(FIXTURES)) {
    const kind = name.replace(/\.csv$/, "");
    if (isEntityKind(kind)) files[kind] = readFileSync(join(FIXTURES, name), "utf8");
  }
  return new InMemoryDirectory(snapshotFromCsv(files).snapshot);
}

/** Una respuesta del modelo guionado: bloques fijos o calculados a partir de la solicitud. */
export type Reply = Anthropic.ContentBlock[] | ((req: LlmRequest) => Anthropic.ContentBlock[]);

/** Texto del último mensaje del usuario (no los tool_result). */
export function lastUserText(req: LlmRequest): string {
  for (let i = req.messages.length - 1; i >= 0; i--) {
    const m = req.messages[i]!;
    if (m.role !== "user") continue;
    if (typeof m.content === "string") return m.content;
    const texts = m.content.filter((b) => b.type === "text").map((b) => (b as { text: string }).text);
    if (texts.length > 0) return texts.join("\n");
  }
  return "";
}

/** Resultado de la última herramienta que se ejecutó, como objeto. */
export function lastToolResult(req: LlmRequest): Record<string, unknown> {
  const m = req.messages.at(-1)!;
  if (typeof m.content === "string") return {};
  const block = m.content.filter((b) => b.type === "tool_result").at(-1) as { content?: unknown } | undefined;
  const raw = typeof block?.content === "string" ? block.content : JSON.stringify(block?.content ?? {});
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return { raw };
  }
}

export const photoKey = (req: LlmRequest): string =>
  /\[foto key=([^\]]+)\]/.exec(lastUserText(req))?.[1] ?? "";

export { textBlock, toolUse };

export interface EvalOptions {
  config?: unknown;
  /** Texto que devuelve el transcriptor; null simula que Transcribe no entendió. */
  transcript?: string | null;
}

/**
 * Arnés de evaluación: el mismo camino que la Lambda del worker (persistencia idempotente →
 * enrutador determinista → agente), con Claude guionado, directorio de prueba y reloj virtual.
 * Nunca toca la red ni números reales.
 */
export class EvalHarness {
  readonly sys: LocalSystem;
  readonly llm: ScriptedLlm;
  readonly conversations = new InMemoryConversationStore();
  readonly agent: ConversationAgent;
  readonly stored = new Map<string, { processed: boolean }>();
  readonly agentTurns: string[] = [];
  private queue: Reply[] = [];
  private seq = 0;

  constructor(options: EvalOptions = {}) {
    const directory = fixtureDirectory();
    this.sys = createLocalSystem({ directory, config: options.config ?? { copilotMode: false } });
    this.llm = new ScriptedLlm((req) => {
      const next = this.queue.shift();
      if (!next) return [textBlock("Entendido.")];
      return typeof next === "function" ? next(req) : next;
    });
    this.agent = new ConversationAgent({
      llm: this.llm,
      engine: this.sys.engine,
      directory,
      channel: this.sys.channel,
      media: this.sys.media,
      transcriber: { transcribe: async () => options.transcript ?? null },
      store: this.conversations,
      now: this.sys.clock.now,
      logger: this.sys.logger,
      model: "anthropic.claude-sonnet-5-5",
    });
  }

  /** Guion de Claude para el próximo mensaje del conductor (una entrada por llamada al modelo). */
  claude(...replies: Reply[]): this {
    this.queue.push(...replies);
    return this;
  }

  get pendingScript(): number {
    return this.queue.length;
  }

  private readonly store: MessageStore = {
    saveInbound: async (m) => {
      if (this.stored.has(m.messageId)) return false;
      this.stored.set(m.messageId, { processed: false });
      return true;
    },
    isProcessed: async (m) => this.stored.get(m.messageId)?.processed ?? false,
    markProcessed: async (m) => {
      this.stored.set(m.messageId, { processed: true });
    },
  };

  message(
    from: string,
    content: InboundMessage["content"],
    messageId = `wamid.eval-${++this.seq}`,
  ): InboundMessage {
    return {
      channel: "simulator",
      messageId,
      from,
      timestamp: this.sys.clock.now(),
      profileName: "Perfil",
      content,
    };
  }

  /** Entrega mensajes como lo haría la cola FIFO (un lote). Devuelve los fallos reportados a SQS. */
  async deliver(...messages: InboundMessage[]): Promise<string[]> {
    const records = messages.map(
      (m, i) =>
        ({
          messageId: `sqs-${m.messageId}-${i}`,
          body: JSON.stringify(m),
          attributes: { MessageGroupId: m.from },
        }) as unknown as SQSRecord,
    );
    const out = await processBatch(records, {
      store: this.store,
      logger: { info: () => {}, error: () => {} },
      handle: async (msg) => {
        const routed = await this.sys.router.route(msg);
        if (!routed.handled) this.agentTurns.push((await this.agent.handle(msg)).caseId);
      },
    });
    return out.batchItemFailures.map((f) => f.itemIdentifier);
  }

  async send(from: string, content: InboundMessage["content"]): Promise<void> {
    const failures = await this.deliver(this.message(from, content));
    if (failures.length > 0) throw new Error(`el worker falló procesando el mensaje de ${from}`);
  }

  driver(text: string): Promise<void> {
    return this.send(PHONES.DRIVER, { type: "text", text });
  }

  button(from: string, replyId: string): Promise<void> {
    return this.send(from, { type: "interactive", replyId });
  }

  photo(from: string, mediaId: string): Promise<void> {
    this.sys.channel.registerMedia(mediaId, {
      data: new Uint8Array([0xff, 0xd8, 0xff]),
      mimeType: "image/jpeg",
    });
    return this.send(from, { type: "image", mediaId });
  }

  /** Avanza el reloj ejecutando todos los tiempos vencidos (lo que haría Step Functions). */
  wait(ms: number): Promise<void> {
    return this.sys.runUntil(this.sys.clock.now() + ms);
  }

  sent(phone: string): OutboundMessage[] {
    return this.sys.channel.sentTo(phone).map((m) => m.message);
  }

  lastSent(phone: string): OutboundMessage | undefined {
    return this.sent(phone).at(-1);
  }

  templates(phone: string): string[] {
    return this.sent(phone).flatMap((m) => (m.type === "template" ? [m.name] : []));
  }

  async case(caseId = "C-1001") {
    const rec = await this.sys.repo.get(caseId);
    if (!rec) throw new Error(`no existe ${caseId}`);
    return rec;
  }
}

/** Datos del incidente como los registraría Claude tras conversar con el conductor. */
export const PINCHAZO_INCIDENT = {
  incident_type: "PINCHAZO",
  summary: "Pinchazo llanta delantera izquierda",
  tire_position: "E1-IZQ",
  tire_size: "295/80R22.5",
  has_spare: true,
  safe_location: true,
  passengers_or_cargo: "carga seca",
  address_or_reference: "Vía 40 con calle 77",
  accident: false,
  risk_to_people: false,
  dangerous_site: false,
};

/**
 * Diagnóstico completo con el conductor hasta pedir el despacho: placa, novedad, servicio,
 * ubicación y fotos. Devuelve el resultado de start_dispatch que vio Claude.
 */
export async function diagnose(
  h: EvalHarness,
  opts: {
    plate?: string;
    service?: string;
    incident?: Partial<typeof PINCHAZO_INCIDENT>;
    text?: string;
  } = {},
): Promise<Record<string, unknown>> {
  h.claude(
    [toolUse("identify_vehicle", { plate: opts.plate ?? "TCA101" })],
    [toolUse("record_incident", { ...PINCHAZO_INCIDENT, ...opts.incident })],
    [toolUse("classify_service", { service_code: opts.service ?? "PINCHAZO" })],
    [toolUse("request_location", {}), toolUse("request_photos", {})],
    [
      textBlock(
        "Ya registré la novedad. Comparte tu ubicación y envíame una foto de la llanta y otra de la placa.",
      ),
    ],
  );
  await h.driver(opts.text ?? "Buenas, se me pinchó la llanta delantera izquierda. Placa TCA101");

  h.claude([textBlock("Recibida tu ubicación. Ahora las fotos, por favor.")]);
  await h.send(PHONES.DRIVER, { type: "location", lat: 10.98, lng: -74.8, address: "Vía 40 con calle 77" });

  h.claude(
    (req) => [
      toolUse("assess_photo", {
        photo_key: photoKey(req),
        kind: "TIRE",
        conclusive: true,
        notes: "Pinchazo visible",
      }),
    ],
    [textBlock("Bien, se ve la llanta. Falta la placa.")],
  );
  await h.photo(PHONES.DRIVER, "img-llanta");

  let dispatch: Record<string, unknown> = {};
  h.claude(
    (req) => [
      toolUse("assess_photo", {
        photo_key: photoKey(req),
        kind: "PLATE",
        conclusive: true,
        notes: "Placa legible",
      }),
    ],
    [toolUse("start_dispatch", {})],
    (req) => {
      dispatch = lastToolResult(req);
      return [textBlock("Listo, ya estoy buscando el técnico más cercano. Te aviso apenas confirme.")];
    },
  );
  await h.photo(PHONES.DRIVER, "img-placa");
  return dispatch;
}
