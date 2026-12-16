import type { DirectoryProvider } from "@lorry/providers";
import { LocalPipeline } from "./local-pipeline.js";
import { newMessageId, type SimMessage } from "./meta-payload.js";

/**
 * Escenarios de la fase 0 (infraestructura de entrada). Los escenarios conversacionales de la
 * sección 9 (pinchazo, aliado al minuto 10, etc.) se agregan en la fase 1 sobre este mismo arnés.
 */
export interface ScenarioResult {
  passed: boolean;
  log: string[];
}

type Scenario = (pipeline: LocalPipeline, directory: DirectoryProvider) => Promise<ScenarioResult>;

const msg = (from: string, content: SimMessage["content"], id = newMessageId()): SimMessage => ({
  from,
  id,
  timestamp: Math.floor(Date.now() / 1000),
  content,
});

function check(log: string[], ok: boolean, description: string): boolean {
  log.push(`${ok ? "✓" : "✗"} ${description}`);
  return ok;
}

export const SCENARIOS = {
  /** Criterio 9: mensajes duplicados del webhook. */
  duplicados: async (pipeline) => {
    const log: string[] = [];
    const m = msg("15550100001", { type: "text", text: "Se me pinchó una llanta en la Circunvalar" });
    const first = await pipeline.deliver([m]);
    const retry = await pipeline.deliver([m]);
    const sameBatchDup = await pipeline.deliver([
      msg("15550100002", { type: "text", text: "hola" }, "wamid.X"),
      msg("15550100002", { type: "text", text: "hola" }, "wamid.X"),
    ]);
    const results = [
      check(log, first.processed.length === 1, "el primer envío llega al worker"),
      check(log, retry.processed.length === 0, "el reintento de Meta se descarta en el ingreso"),
      check(log, JSON.parse(retry.response.body).duplicates === 1, "el ingreso reporta 1 duplicado"),
      check(
        log,
        sameBatchDup.processed.length === 1,
        "un duplicado dentro del mismo webhook también se descarta",
      ),
      check(log, pipeline.stored.length === 2, "solo quedan 2 mensajes persistidos"),
    ];
    return { passed: results.every(Boolean), log };
  },

  /** Identificación de cada actor por su número (sección 3.2, Recepción). */
  identificacion: async (pipeline) => {
    const log: string[] = [];
    const cases: Array<[string, string]> = [
      ["15550100001", "DRIVER"],
      ["15550100101", "WORKSHOP"],
      ["15550100201", "ALLY"],
      ["15550100301", "COORDINATOR"],
      ["15550100309", "DIRECTOR"],
      ["15559990000", "UNKNOWN"],
    ];
    const results: boolean[] = [];
    for (const [phone, role] of cases) {
      const r = await pipeline.deliver([msg(phone, { type: "text", text: "hola" })]);
      results.push(check(log, r.processed[0]?.contact.role === role, `${phone} se identifica como ${role}`));
    }
    return { passed: results.every(Boolean), log };
  },

  /** Todos los tipos de contenido que enviará un conductor, incluido audio (criterio 9). */
  contenidos: async (pipeline) => {
    const log: string[] = [];
    const from = "15550100001";
    const r = await pipeline.deliver([
      msg(from, { type: "text", text: "Estalló la llanta delantera" }),
      msg(from, { type: "location", lat: 10.9878, lng: -74.7889, name: "Vía 40" }),
      msg(from, { type: "image", mediaId: "SIM_FOTO_LLANTA", caption: "llanta" }),
      msg(from, { type: "audio", mediaId: "SIM_AUDIO_1" }),
    ]);
    const types = r.processed.map((p) => p.message.content.type);
    const results = [
      check(
        log,
        types.join(",") === "text,location,image,audio",
        `se normalizan en orden: ${types.join(", ")}`,
      ),
      check(log, pipeline.rawStore.objects.size === 1, "el webhook crudo queda auditado"),
    ];
    return { passed: results.every(Boolean), log };
  },

  /** Firma alterada: nada entra al sistema. */
  firma: async (pipeline) => {
    const log: string[] = [];
    const r = await pipeline.deliver([msg("15550100001", { type: "text", text: "hola" })], { tamper: true });
    const results = [
      check(log, r.response.statusCode === 401, "el ingreso responde 401"),
      check(
        log,
        pipeline.queue.messages.length === 0 && pipeline.rawStore.objects.size === 0,
        "no se encola ni se persiste nada",
      ),
    ];
    return { passed: results.every(Boolean), log };
  },
} satisfies Record<string, Scenario>;

export async function runScenario(
  name: keyof typeof SCENARIOS,
  directory: DirectoryProvider,
): Promise<ScenarioResult> {
  const scenario: Scenario = SCENARIOS[name];
  return scenario(new LocalPipeline(directory), directory);
}
