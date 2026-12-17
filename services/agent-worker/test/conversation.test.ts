import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { InboundMessage } from "@lorry/domain";
import { createLocalSystem } from "@lorry/engine";
import { InMemoryDirectory, isEntityKind, snapshotFromCsv, type EntityKind } from "@lorry/providers";
import {
  BedrockLlm,
  ConversationAgent,
  InMemoryConversationStore,
  NoTranscriber,
  ScriptedLlm,
  TOOL_DEFINITIONS,
  message,
  runTool,
  textBlock,
  toolUse,
  type LlmRequest,
  type ScriptStep,
} from "../src/index.js";

const FIXTURES = fileURLToPath(new URL("../../../tools/simulator/fixtures/directorio", import.meta.url));
function directory() {
  const files: Partial<Record<EntityKind, string>> = {};
  for (const name of readdirSync(FIXTURES)) {
    const kind = name.replace(/\.csv$/, "");
    if (isEntityKind(kind)) files[kind] = readFileSync(join(FIXTURES, name), "utf8");
  }
  return new InMemoryDirectory(snapshotFromCsv(files).snapshot);
}

const DRIVER = "15550100001";
let seq = 0;
const msg = (content: InboundMessage["content"], at: number, from = DRIVER): InboundMessage => ({
  channel: "simulator",
  messageId: `m${++seq}`,
  from,
  timestamp: at,
  profileName: "Perfil WA",
  content,
});

function setup(step: ScriptStep, opts: { config?: unknown; transcript?: string | null } = {}) {
  const dir = directory();
  const sys = createLocalSystem({ directory: dir, config: opts.config ?? { copilotMode: false } });
  const llm = new ScriptedLlm(step);
  const store = new InMemoryConversationStore();
  const agent = new ConversationAgent({
    llm,
    engine: sys.engine,
    directory: dir,
    channel: sys.channel,
    media: sys.media,
    transcriber:
      opts.transcript === undefined
        ? new NoTranscriber()
        : { transcribe: async () => opts.transcript ?? null },
    store,
    now: sys.clock.now,
    logger: sys.logger,
    model: "anthropic.claude-sonnet-5-5",
  });
  return { sys, llm, agent, store, dir };
}

const lastUserText = (req: LlmRequest): string => {
  const last = req.messages[req.messages.length - 1]!;
  const content = Array.isArray(last.content) ? last.content : [{ type: "text", text: last.content }];
  return content.map((b) => ("text" in b ? b.text : "content" in b ? String(b.content) : "")).join("\n");
};

describe("ConversationAgent", () => {
  it("primer mensaje: abre el caso, identifica al conductor, envía la respuesta y guarda el historial", async () => {
    const { sys, agent, llm, store } = setup(() => [textBlock("Hola Carlos, ¿me compartes tu ubicación?")]);
    await sys.activity.recordInbound(DRIVER, sys.clock.now());
    const r = await agent.handle(msg({ type: "text", text: "se me pinchó una llanta" }, sys.clock.now()));
    expect(r).toMatchObject({
      caseId: "C-1001",
      reply: "Hola Carlos, ¿me compartes tu ubicación?",
      promptVersion: "v1",
    });
    const rec = await sys.repo.get("C-1001");
    expect(rec!.facts.driverName).toBe("Carlos Prueba");
    expect(rec!.workflow.status).toBe("IDENTIFICANDO");
    expect(sys.channel.sentTo(DRIVER).at(-1)!.message).toEqual({
      type: "text",
      text: "Hola Carlos, ¿me compartes tu ubicación?",
    });
    expect((await store.recent("C-1001", 10)).map((t) => t.role)).toEqual(["user", "assistant"]);

    const req = llm.requests[0]!;
    expect(req).toMatchObject({ model: "anthropic.claude-sonnet-5-5", output_config: { effort: "low" } });
    expect(req.tools).toBe(undefined === req.tools ? undefined : req.tools);
    expect(req.tools!.length).toBe(TOOL_DEFINITIONS.length);
    expect(lastUserText(req)).toContain("<estado_caso>");
    expect(lastUserText(req)).toContain("se me pinchó una llanta");
    // Todas las tools son estrictas y sin propiedades extra.
    for (const t of TOOL_DEFINITIONS) {
      expect(t.strict).toBe(true);
      expect(t.input_schema.additionalProperties).toBe(false);
      expect(t.input_schema.required).toEqual(Object.keys(t.input_schema.properties ?? {}));
    }
  });

  it("ciclo de herramientas hasta despachar: placa, novedad, servicio, ubicación y fotos", async () => {
    const steps: ScriptStep = (req, call) => {
      const scripted = [
        [toolUse("identify_vehicle", { plate: "tca-101" })],
        [
          toolUse("record_incident", {
            incident_type: "PINCHAZO",
            summary: "Pinchazo delantera izquierda",
            tire_position: "E1-IZQ",
            tire_size: null,
            has_spare: true,
            safe_location: true,
            passengers_or_cargo: "vacío",
            address_or_reference: "frente a la bomba",
            accident: false,
            risk_to_people: null,
            dangerous_site: null,
          }),
          toolUse("classify_service", { service_code: "PINCHAZO" }),
        ],
        [toolUse("start_dispatch", {})],
        [textBlock("Listo, ya estoy gestionando tu servicio. Te aviso apenas haya confirmación.")],
      ];
      void req;
      return scripted[call]!;
    };
    const { sys, agent } = setup(steps);
    await sys.activity.recordInbound(DRIVER, sys.clock.now());
    const { record } = await sys.engine.openCase(DRIVER);
    await sys.engine.updateFacts(record.caseId, (f) => {
      f.location = { lat: 10.98, lng: -74.8 };
      f.photos.push(
        { kind: "TIRE", key: "t", at: 0, from: "DRIVER" },
        { kind: "PLATE", key: "p", at: 0, from: "DRIVER" },
      );
      f.tirePhotoConclusive = true;
    });
    const r = await agent.handle(
      msg({ type: "text", text: "TCA 101, pinchazo adelante izquierda" }, sys.clock.now()),
    );
    expect(r.toolsUsed).toEqual([
      "identify_vehicle",
      "record_incident",
      "classify_service",
      "start_dispatch",
    ]);
    const rec = (await sys.repo.get(record.caseId))!;
    expect(rec.facts).toMatchObject({
      plate: "TCA101",
      vehicleCheck: "FOUND_ACTIVE",
      clientName: "Transportes del Caribe SAS",
      serviceCheck: "IN_CATALOG",
      hasSpare: true,
      location: { reference: "frente a la bomba" },
    });
    expect(rec.workflow.phase).toBe("WORKSHOP_SEARCH");
  });

  it("foto del conductor: se guarda, se envía al modelo como imagen y se evalúa", async () => {
    let photoKey = "";
    const { sys, agent, llm } = setup((req, call) => {
      if (call === 0) {
        photoKey = /\[foto key=([^\]]+)\]/.exec(lastUserText(req))![1]!;
        return [
          toolUse("assess_photo", { photo_key: photoKey, kind: "TIRE", conclusive: false, notes: "borrosa" }),
        ];
      }
      return [textBlock("La foto se ve borrosa, ¿me envías otra más de cerca?")];
    });
    sys.channel.registerMedia("img1", { data: new Uint8Array([255, 216, 255]), mimeType: "image/jpeg" });
    await agent.handle(msg({ type: "image", mediaId: "img1", caption: "la llanta" }, sys.clock.now()));
    const content = llm.requests[0]!.messages.at(-1)!.content as Array<{ type: string }>;
    expect(content.map((b) => b.type)).toEqual(["text", "image"]);
    const rec = (await sys.repo.get("C-1001"))!;
    expect(rec.facts.photos).toEqual([
      expect.objectContaining({ key: photoKey, kind: "TIRE", from: "DRIVER" }),
    ]);
    expect(rec.facts.tirePhotoConclusive).toBe(false);
    expect(rec.facts.observations).toEqual(["Foto llanta: borrosa"]);
    // Un formato que el modelo no puede ver se registra igual, sin imagen.
    sys.channel.registerMedia("img2", { data: new Uint8Array([1]), mimeType: "image/heic" });
    await agent.handle(msg({ type: "image", mediaId: "img2" }, sys.clock.now()));
    expect(lastUserText(llm.requests.at(-1)!)).toContain("formato no visible");
  });

  it("audio transcrito, ubicación compartida, botones y tipos no soportados llegan como texto", async () => {
    const { sys, agent, llm } = setup(() => [textBlock("ok")], { transcript: "estoy en la vía 40" });
    sys.channel.registerMedia("aud", { data: new Uint8Array([0]), mimeType: "audio/ogg" });
    await agent.handle(msg({ type: "audio", mediaId: "aud" }, sys.clock.now()));
    expect(lastUserText(llm.requests.at(-1)!)).toContain("[audio] estoy en la vía 40");
    await agent.handle(
      msg({ type: "location", lat: 10.9, lng: -74.8, address: "Vía 40 km 3" }, sys.clock.now()),
    );
    expect(lastUserText(llm.requests.at(-1)!)).toContain("[ubicación compartida: Vía 40 km 3]");
    expect((await sys.repo.get("C-1001"))!.facts.location).toEqual({
      lat: 10.9,
      lng: -74.8,
      address: "Vía 40 km 3",
    });
    await agent.handle(
      msg({ type: "location", lat: 10.91, lng: -74.81, name: "Bomba Terpel" }, sys.clock.now()),
    );
    await agent.handle(msg({ type: "location", lat: 10.92, lng: -74.82 }, sys.clock.now()));
    await agent.handle(msg({ type: "interactive", replyId: "x", title: "Sí" }, sys.clock.now()));
    expect(lastUserText(llm.requests.at(-1)!)).toContain("Sí");
    await agent.handle(msg({ type: "interactive", replyId: "solo-id" }, sys.clock.now()));
    await agent.handle(msg({ type: "unsupported", rawType: "sticker" }, sys.clock.now()));
    expect(lastUserText(llm.requests.at(-1)!)).toContain("sticker");

    const noText = setup(() => [textBlock("ok")]);
    noText.sys.channel.registerMedia("aud", { data: new Uint8Array([0]), mimeType: "audio/ogg" });
    await noText.agent.handle(msg({ type: "audio", mediaId: "aud" }, noText.sys.clock.now()));
    expect(lastUserText(noText.llm.requests[0]!)).toContain("no se pudo transcribir");
  });

  it("si el modelo falla o se niega: respuesta de contingencia y escalamiento", async () => {
    const { sys, agent } = setup(() => {
      throw new Error("bedrock caído");
    });
    const r = await agent.handle(msg({ type: "text", text: "hola" }, sys.clock.now()));
    expect(r.reply).toMatch(/coordinador/);
    expect((await sys.repo.get("C-1001"))!.workflow.escalation).toMatchObject({
      kind: "TRANSFER",
      detail: "Falla del agente",
    });

    const refusal = setup(() => message([], "refusal"));
    expect((await refusal.agent.handle(msg({ type: "text", text: "hola" }, 0))).reply).toMatch(/coordinador/);
  });

  it("tool que falla, pause_turn, respuesta vacía y límite de iteraciones", async () => {
    const { sys, agent } = setup((_req, call) =>
      call === 0
        ? message([], "pause_turn")
        : call === 1
          ? [toolUse("identify_vehicle", { plate: "TCA101" })]
          : [],
    );
    sys.engine.updateFacts = async () => {
      throw new Error("dynamo");
    };
    const r = await agent.handle(msg({ type: "text", text: "TCA101" }, sys.clock.now())).catch((e) => e);
    // openCase crea el caso, pero identificar al conductor falla: el error se propaga para reintento SQS.
    expect(String(r)).toContain("dynamo");

    const loop = setup(() => [toolUse("get_case_status", {})]);
    const out = await loop.agent.handle(msg({ type: "text", text: "¿cómo va?" }, 0));
    expect(out.reply).toBeNull();
    expect(out.toolsUsed).toHaveLength(8);
    expect(loop.sys.logger.lines.some((l) => l.msg === "se agotaron las iteraciones de herramientas")).toBe(
      true,
    );

    const failing = setup((_req, call) =>
      call === 0 ? [toolUse("cancel_case", { reason: "x" })] : [textBlock("listo")],
    );
    failing.sys.engine.handle = async () => {
      throw new Error("boom");
    };
    const f = await failing.agent.handle(msg({ type: "text", text: "cancela" }, 0)).catch((e) => String(e));
    expect(String(f)).toContain("boom");
  });
});

describe("herramientas", () => {
  async function ctx(config: unknown = { copilotMode: false }) {
    const s = setup(() => [], { config });
    const { record } = await s.sys.engine.openCase(DRIVER);
    const c = { caseId: record.caseId, engine: s.sys.engine, directory: s.dir, now: s.sys.clock.now };
    const run = (name: string, input: Record<string, unknown> = {}) => runTool(name, input, c);
    return { ...s, run, caseId: record.caseId };
  }

  it("identify_vehicle: activa, sin contrato, no registrada e inválida", async () => {
    const { run, sys, caseId } = await ctx();
    expect(await run("identify_vehicle", { plate: "x" })).toEqual({ ok: false, error: "PLACA_INVALIDA" });
    expect(await run("identify_vehicle", { plate: "ZZZ999" })).toEqual({
      ok: true,
      plate: "ZZZ999",
      result: "NO_REGISTRADA",
    });
    expect(await run("identify_vehicle", { plate: "VOL301" })).toMatchObject({ result: "SIN_CONTRATO" });
    expect(await run("identify_vehicle", { plate: "TCA101" })).toMatchObject({
      result: "ACTIVA",
      tirePositions: expect.arrayContaining(["E1-IZQ"]),
    });
    expect((await sys.repo.get(caseId))!.workflow.status).toBe("DIAGNOSTICANDO");
  });

  it("record_incident no apaga hechos de seguridad y guarda referencias sin ubicación como observación", async () => {
    const { run, sys, caseId } = await ctx();
    const base = {
      incident_type: null,
      summary: null,
      tire_position: null,
      tire_size: "11R22.5",
      has_spare: null,
      safe_location: null,
      passengers_or_cargo: null,
      risk_to_people: null,
      dangerous_site: true,
    };
    await run("record_incident", { ...base, address_or_reference: "km 5", accident: true });
    await run("record_incident", {
      ...base,
      address_or_reference: null,
      accident: false,
      dangerous_site: false,
    });
    const f = (await sys.repo.get(caseId))!.facts;
    expect(f.safety).toEqual({ accident: true, riskToPeople: false, dangerousSite: true });
    expect(f.observations).toEqual(["Referencia de ubicación: km 5"]);
    expect(f.tireSize).toBe("11R22.5");
  });

  it("classify_service: válido, fuera de catálogo, desconocido y cambio de llanta", async () => {
    const { run, sys, caseId } = await ctx();
    expect(await run("classify_service", { service_code: "NOPE" })).toMatchObject({
      ok: false,
      validCodes: expect.arrayContaining(["PINCHAZO", "FUERA_DE_CATALOGO"]),
    });
    expect(await run("classify_service", { service_code: "cambio_llanta" })).toMatchObject({ ok: true });
    expect((await sys.repo.get(caseId))!.facts.isTireChange).toBe(true);
    expect(await run("classify_service", { service_code: "FUERA_DE_CATALOGO" })).toEqual({
      ok: true,
      result: "FUERA_DE_CATALOGO",
    });
    expect((await sys.repo.get(caseId))!.facts).toMatchObject({ serviceCheck: "OUT_OF_CATALOG" });
  });

  it("request_location, request_photos, assess_photo, add_observation, get_case_status", async () => {
    const { run, sys, caseId } = await ctx();
    await run("request_location");
    expect(sys.channel.sentTo(DRIVER).at(-1)!.message.type).toBe("location_request");
    const t0 = sys.clock.now();
    await run("request_photos");
    sys.clock.advance(1000);
    await run("request_photos");
    expect((await sys.repo.get(caseId))!.facts.photosRequestedAt).toBe(t0);
    expect(
      await run("assess_photo", { photo_key: "nope", kind: "TIRE", conclusive: true, notes: "" }),
    ).toEqual({ ok: false, error: "FOTO_NO_ENCONTRADA" });
    await sys.engine.updateFacts(caseId, (f) =>
      f.photos.push(
        { kind: "OTHER", key: "k", at: 0, from: "DRIVER" },
        { kind: "OTHER", key: "k2", at: 0, from: "DRIVER" },
      ),
    );
    expect(
      await run("assess_photo", { photo_key: "k", kind: "PLATE", conclusive: true, notes: "legible" }),
    ).toEqual({ ok: true });
    await run("assess_photo", { photo_key: "k2", kind: "OTHER", conclusive: true, notes: "entorno" });
    expect(await run("add_observation", { text: " ", client_attributable: false })).toEqual({
      ok: false,
      error: "TEXTO_VACIO",
    });
    await run("add_observation", { text: "llanta lisa", client_attributable: true });
    const f = (await sys.repo.get(caseId))!.facts;
    expect(f.observations).toEqual(["Foto placa: legible", "Foto adicional: entorno", "llanta lisa"]);
    expect(f.clientAttributableCause).toBe("llanta lisa");
    expect(await run("get_case_status")).toMatchObject({
      ok: true,
      estado: "NUEVO",
      recurso: null,
      escalamientoAbierto: null,
    });
    expect(await run("nope")).toEqual({ ok: false, error: "HERRAMIENTA_DESCONOCIDA" });
  });

  it("escalate antes y durante el despacho; confirm_resolution y cancel_case", async () => {
    const { run, sys, caseId } = await ctx();
    expect(
      await run("escalate", { reason: "HUMAN_REQUESTED", detail: "quiere hablar con alguien" }),
    ).toMatchObject({ outcome: "ESCALATED", kind: "TRANSFER" });
    expect(await run("escalate", { reason: "OTHER", detail: "" })).toEqual({
      ok: true,
      outcome: "ESCALATED",
    });

    const other = await ctx();
    for (const reason of ["CUSTOMER_UPSET", "ACCIDENT", "RISK_TO_PEOPLE", "DANGEROUS_SITE"]) {
      const c = await ctx();
      expect(await c.run("escalate", { reason, detail: "x" })).toMatchObject({ outcome: "ESCALATED" });
    }
    // Ya despachado: el escalamiento es un aviso a la cadena.
    await other.sys.engine.updateFacts(other.caseId, (f) => {
      f.vehicleCheck = "FOUND_ACTIVE";
      f.location = { lat: 10.98, lng: -74.8 };
      f.incidentType = "PINCHAZO";
      f.tirePosition = "x";
      f.hasSpare = true;
      f.safeLocation = true;
      f.passengersOrCargo = "nada";
      f.serviceCode = "PINCHAZO";
      f.serviceCheck = "IN_CATALOG";
      f.photos.push(
        { kind: "TIRE", key: "a", at: 0, from: "DRIVER" },
        { kind: "PLATE", key: "b", at: 0, from: "DRIVER" },
      );
    });
    expect(await other.run("start_dispatch")).toEqual({ ok: true, outcome: "DISPATCHED" });
    expect(await other.run("escalate", { reason: "ACCIDENT", detail: "choque" })).toEqual({
      ok: true,
      outcome: "ESCALATED",
    });
    expect(await other.run("escalate", { reason: "CUSTOMER_UPSET", detail: "" })).toEqual({
      ok: true,
      outcome: "ESCALATED",
    });
    expect(await other.run("confirm_resolution", { rolling: true })).toEqual({
      ok: false,
      outcome: "UNEXPECTED_IN_PHASE",
    });
    expect(await other.run("cancel_case", { reason: "" })).toEqual({ ok: true, outcome: "CANCELADO" });
    expect((await other.sys.repo.get(other.caseId))!.workflow.status).toBe("CANCELADO");
    void sys;
    void caseId;
  });
});

describe("BedrockLlm", () => {
  const req: LlmRequest = {
    model: "principal",
    max_tokens: 10,
    messages: [{ role: "user", content: "hola" }],
  };

  it("reintenta una vez con el modelo de respaldo si el principal se niega", async () => {
    const calls: string[] = [];
    const client = {
      messages: {
        create: async (r: LlmRequest) => {
          calls.push(r.model);
          return message([textBlock(r.model)], r.model === "principal" ? "refusal" : "end_turn", r.model);
        },
      },
    };
    const llm = new BedrockLlm({ region: "us-east-1", fallbackModel: "respaldo", client: client as never });
    const out = await llm.createMessage(req);
    expect(calls).toEqual(["principal", "respaldo"]);
    expect(out.stop_reason).toBe("end_turn");
    const noFallback = new BedrockLlm({ region: "us-east-1", client: client as never });
    expect((await noFallback.createMessage(req)).stop_reason).toBe("refusal");
  });

  it("se construye con el cliente de Bedrock Mantle sin llaves en el código", () => {
    expect(new BedrockLlm({ region: "us-east-1" })).toBeInstanceOf(BedrockLlm);
  });
});
