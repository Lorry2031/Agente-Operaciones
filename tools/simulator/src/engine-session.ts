import { BedrockLlm, ConversationAgent, InMemoryConversationStore, NoTranscriber } from "@lorry/agent-worker";
import type { OutboundMessage } from "@lorry/channels";
import type { InboundMessage } from "@lorry/domain";
import { VirtualClock, createLocalSystem, type CaseFacts, type LocalSystem } from "@lorry/engine";
import type { InMemoryDirectory } from "@lorry/providers";
import { LocalPipeline } from "./local-pipeline.js";

/**
 * Sesión del simulador con el motor real: webhook firmado → ingreso → worker → enrutador → motor
 * (y Claude en Bedrock si se pide). Tiempo virtual: `advance` ejecuta los tiempos vencidos como lo
 * haría Step Functions. Los envíos quedan en memoria: ningún número real recibe nada.
 */
export class EngineSession {
  readonly sys: LocalSystem;
  readonly pipeline: LocalPipeline;
  readonly agent: ConversationAgent | null;
  private shown = 0;
  /** Mensajes de conductores que nadie atendió porque no hay Claude configurado. */
  readonly unattended: InboundMessage[] = [];

  constructor(
    readonly directory: InMemoryDirectory,
    options: { bedrock?: { region: string; model: string }; config?: unknown; start?: number } = {},
  ) {
    this.sys = createLocalSystem({
      directory,
      config: options.config ?? { copilotMode: false },
      clock: new VirtualClock(options.start ?? Date.now()),
    });
    this.agent = options.bedrock
      ? new ConversationAgent({
          llm: new BedrockLlm({ region: options.bedrock.region }),
          engine: this.sys.engine,
          directory,
          channel: this.sys.channel,
          media: this.sys.media,
          transcriber: new NoTranscriber(),
          store: new InMemoryConversationStore(),
          now: this.sys.clock.now,
          logger: this.sys.logger,
          model: options.bedrock.model,
        })
      : null;
    this.pipeline = new LocalPipeline(directory, async (msg) => {
      const routed = await this.sys.router.route(msg);
      if (routed.handled) return;
      if (this.agent) await this.agent.handle(msg);
      else {
        // Sin Claude se abre el caso igual, para poder completar el diagnóstico con /datos.
        await this.sys.engine.openCase(routed.phone);
        this.unattended.push(msg);
      }
    });
  }

  now(): number {
    return this.sys.clock.now();
  }

  /** Avanza el reloj virtual ejecutando lo que venza (recordatorios, aliados, escalamientos). */
  advance(minutes: number): Promise<void> {
    return this.sys.runUntil(this.now() + minutes * 60_000);
  }

  /** Completa los datos del diagnóstico como lo haría Claude (pinchazo del TCA101 en Barranquilla). */
  async fillDemoFacts(phone: string): Promise<string> {
    const { record } = await this.sys.engine.openCase(phone);
    await this.sys.engine.updateFacts(record.caseId, demoFacts);
    return record.caseId;
  }

  async dispatch(phone: string) {
    const rec = await this.sys.repo.getOpenByDriver(phone);
    if (!rec) return null;
    return this.sys.engine.evaluateDispatch(rec.caseId);
  }

  async status(phone: string): Promise<string[]> {
    const open = await this.sys.repo.listOpen();
    const recs = open.filter((r) => r.driverPhone === phone);
    const all = recs.length > 0 ? recs : open;
    return all.map((r) => {
      const w = r.workflow;
      const who = w.assignment ? ` · asignado a ${w.assignment.resource.name}` : "";
      const esc = w.escalation ? ` · escalamiento ${w.escalation.kind} (${w.escalation.reason})` : "";
      const wake = r.wakeAt ? ` · próximo tiempo en ${Math.round((r.wakeAt - this.now()) / 1000)} s` : "";
      return `${r.caseId} [${w.status} / ${w.phase}]${who}${esc}${wake}`;
    });
  }

  /** Mensajes salientes desde la última consulta, en una línea legible por destinatario. */
  newOutbound(): string[] {
    const fresh = this.sys.channel.sent.slice(this.shown);
    this.shown = this.sys.channel.sent.length;
    return fresh.map((s) => `→ ${s.to}: ${describe(s.message)}`);
  }
}

export function describe(m: OutboundMessage): string {
  switch (m.type) {
    case "text":
      return m.text;
    case "template":
      return `[plantilla ${m.name}] ${m.bodyParams.join(" | ")}${m.quickReplyPayloads?.length ? ` (botones: ${m.quickReplyPayloads.join(", ")})` : ""}`;
    case "buttons":
      return `${m.body} (botones: ${m.buttons.map((b) => `${b.title}=${b.id}`).join(", ")})`;
    case "list":
      return `${m.body} (lista: ${m.rows.map((r) => `${r.title}=${r.id}`).join(", ")})`;
    case "location_request":
      return `[pide ubicación] ${m.body}`;
    default:
      return JSON.stringify(m);
  }
}

function demoFacts(f: CaseFacts): void {
  f.driverName ??= "Carlos Prueba";
  f.plate = "TCA101";
  f.clientId = "CLI-001";
  f.clientName = "Transportes del Caribe SAS";
  f.vehicleCheck = "FOUND_ACTIVE";
  f.location ??= { lat: 10.98, lng: -74.8, address: "Vía 40 con calle 77" };
  f.incidentType = "PINCHAZO";
  f.incidentSummary = "Pinchazo llanta delantera izquierda";
  f.tirePosition = "E1-IZQ";
  f.tireSize = "295/80R22.5";
  f.hasSpare = true;
  f.safeLocation = true;
  f.passengersOrCargo = "carga seca";
  f.serviceCode = "PINCHAZO";
  f.serviceName = "Reparación de pinchazo en vía";
  f.serviceCheck = "IN_CATALOG";
  f.tirePhotoConclusive = true;
  if (!f.photos.some((p) => p.kind === "TIRE"))
    f.photos.push({ kind: "TIRE", key: "sim/llanta", at: 0, from: "DRIVER" });
  if (!f.photos.some((p) => p.kind === "PLATE"))
    f.photos.push({ kind: "PLATE", key: "sim/placa", at: 0, from: "DRIVER" });
}
