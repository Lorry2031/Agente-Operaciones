import type Anthropic from "@anthropic-ai/sdk";
import { normalizePlate } from "@lorry/domain";
import type { CaseEngine, CaseFacts, CaseRecord } from "@lorry/engine";
import type { DirectoryProvider } from "@lorry/providers";
import type { EscalationReason } from "@lorry/rules";

/**
 * Herramientas del agente. Cada una valida su entrada y escribe hechos o llama al motor: el modelo
 * nunca cambia el estado del caso directamente ni le escribe a terceros (no hay "send_message(to)").
 *
 * Esquemas estrictos (`strict: true`, sin propiedades extra, todas requeridas con null para lo que no
 * se sabe) para que el modelo no invente campos.
 */

export const OUT_OF_CATALOG = "FUERA_DE_CATALOGO";

const nullable = (type: "string" | "boolean", description: string, extra: Record<string, unknown> = {}) => ({
  type: [type, "null"],
  description,
  ...extra,
});

const tool = (
  name: string,
  description: string,
  properties: Record<string, unknown> = {},
): Anthropic.Tool => ({
  name,
  description,
  strict: true,
  input_schema: {
    type: "object",
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  },
});

export const TOOL_DEFINITIONS: Anthropic.Tool[] = [
  tool("identify_vehicle", "Valida la placa contra el directorio de flotas de Lorry.", {
    plate: { type: "string", description: "Placa tal como la dio el conductor, ej. TCA101" },
  }),
  tool(
    "record_incident",
    "Registra lo que el conductor contó. Usa null para lo que aún no sabes; los valores no nulos reemplazan los anteriores.",
    {
      incident_type: nullable("string", "Tipo de novedad", {
        enum: ["PINCHAZO", "ESTALLIDO", "LLANTA_BAJA", "RIN_DANADO", "OTRO", null],
      }),
      summary: nullable("string", "Resumen corto en una línea, sin datos personales"),
      tire_position: nullable(
        "string",
        "Posición de la llanta, ej. delantera izquierda, eje 2 derecho exterior",
      ),
      tire_size: nullable("string", "Medida si el conductor la sabe, ej. 295/80R22.5"),
      has_spare: nullable("boolean", "¿Tiene llanta de repuesto?"),
      safe_location: nullable("boolean", "¿Está en un sitio seguro fuera de la vía?"),
      passengers_or_cargo: nullable(
        "string",
        "Pasajeros o carga que lleva, ej. 'vacío', '30 pasajeros', 'carga refrigerada'",
      ),
      address_or_reference: nullable("string", "Dirección o referencia en texto si la dio"),
      accident: nullable("boolean", "¿Hubo accidente?"),
      risk_to_people: nullable("boolean", "¿Hay riesgo para personas (heridos, fuego, humo)?"),
      dangerous_site: nullable("boolean", "¿El vehículo está en un sitio peligroso?"),
    },
  ),
  tool(
    "classify_service",
    `Clasifica el servicio según el catálogo. Usa ${OUT_OF_CATALOG} si no corresponde a ninguno.`,
    {
      service_code: { type: "string", description: "Código del catálogo de servicios" },
    },
  ),
  tool("request_location", "Envía al conductor el botón para compartir su ubicación de WhatsApp."),
  tool("request_photos", "Marca que pediste las fotos de la llanta y de la placa (pídelas en tu mensaje)."),
  tool("assess_photo", "Evalúa una foto que envió el conductor.", {
    photo_key: { type: "string", description: "Identificador de la foto, como aparece en [foto key=...]" },
    kind: { type: "string", enum: ["TIRE", "PLATE", "OTHER"], description: "Qué muestra la foto" },
    conclusive: { type: "boolean", description: "Para TIRE: ¿se ve claramente la novedad reportada?" },
    notes: { type: "string", description: "Observación breve para el coordinador" },
  }),
  tool(
    "start_dispatch",
    "Pide al sistema iniciar el despacho. Responde DISPATCHED, MISSING (con lo que falta) o ESCALATED.",
  ),
  tool("get_case_status", "Consulta el estado actual del caso para responder al conductor."),
  tool("escalate", "Pide intervención de un coordinador.", {
    reason: {
      type: "string",
      enum: ["HUMAN_REQUESTED", "CUSTOMER_UPSET", "ACCIDENT", "RISK_TO_PEOPLE", "DANGEROUS_SITE", "OTHER"],
    },
    detail: { type: "string", description: "Motivo en una línea" },
  }),
  tool("add_observation", "Agrega una observación al caso para el resumen de cierre.", {
    text: { type: "string" },
    client_attributable: { type: "boolean", description: "¿Es una posible causa atribuible al cliente?" },
  }),
  tool("confirm_resolution", "El conductor dice si el vehículo ya rueda después del servicio.", {
    rolling: { type: "boolean" },
  }),
  tool("cancel_case", "El conductor ya no necesita el servicio.", { reason: { type: "string" } }),
];

export interface ToolContext {
  caseId: string;
  engine: CaseEngine;
  directory: DirectoryProvider;
  now: () => number;
}

export type ToolOutput = Record<string, unknown>;

type Input = Record<string, unknown>;

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
const bool = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);

export async function runTool(name: string, input: Input, ctx: ToolContext): Promise<ToolOutput> {
  const { engine, caseId } = ctx;
  switch (name) {
    case "identify_vehicle": {
      const plate = normalizePlate(String(input.plate ?? ""));
      if (!plate) return { ok: false, error: "PLACA_INVALIDA" };
      const found = await ctx.directory.getVehicle(plate);
      const check = !found ? "NOT_FOUND" : found.client.contractActive ? "FOUND_ACTIVE" : "NO_CONTRACT";
      await engine.updateFacts(caseId, (f) => {
        f.plate = plate;
        f.vehicleCheck = check;
        if (found) {
          f.clientId = found.client.clientId;
          f.clientName = found.client.name;
        }
      });
      await engine.handle(caseId, { type: "CONVERSATION_PROGRESS", status: "DIAGNOSTICANDO" });
      if (!found) return { ok: true, plate, result: "NO_REGISTRADA" };
      return {
        ok: true,
        plate,
        result: check === "FOUND_ACTIVE" ? "ACTIVA" : "SIN_CONTRATO",
        client: found.client.name,
        vehicleType: found.vehicle.vehicleType ?? null,
        tirePositions: found.vehicle.tires.map((t) => t.position),
      };
    }
    case "record_incident": {
      const rec = await engine.updateFacts(caseId, (f) => applyIncident(f, input));
      return { ok: true, recorded: snapshot(rec) };
    }
    case "classify_service": {
      const code = String(input.service_code ?? "").toUpperCase();
      if (code === OUT_OF_CATALOG) {
        await engine.updateFacts(caseId, (f) => {
          f.serviceCheck = "OUT_OF_CATALOG";
          delete f.serviceCode;
        });
        return { ok: true, result: OUT_OF_CATALOG };
      }
      const services = await ctx.directory.listServices();
      const service = services.find((s) => s.serviceCode === code);
      if (!service)
        return {
          ok: false,
          error: "CODIGO_DESCONOCIDO",
          validCodes: [...services.map((s) => s.serviceCode), OUT_OF_CATALOG],
        };
      const entries = await ctx.directory.getCatalogEntries(code);
      await engine.updateFacts(caseId, (f) => {
        f.serviceCode = code;
        f.serviceName = service.serviceName;
        f.serviceCheck = "IN_CATALOG";
        f.isTireChange = entries.some((e) => e.isTireChange);
      });
      return { ok: true, service: service.serviceName };
    }
    case "request_location": {
      const rec = await engine.get(caseId);
      await engine.sendMessage(rec, rec.driverPhone, {
        type: "location_request",
        body: "Comparte tu ubicación tocando el botón, así el técnico llega directo.",
      });
      return { ok: true, note: "Botón de ubicación enviado; no repitas la solicitud en tu mensaje." };
    }
    case "request_photos": {
      await engine.updateFacts(caseId, (f) => {
        f.photosRequestedAt ??= ctx.now();
      });
      return { ok: true };
    }
    case "assess_photo": {
      const key = String(input.photo_key ?? "");
      const kind = input.kind as "TIRE" | "PLATE" | "OTHER";
      let found = false;
      const rec = await engine.updateFacts(caseId, (f) => {
        const photo = f.photos.find((p) => p.key === key);
        if (!photo) return;
        found = true;
        photo.kind = kind;
        if (kind === "TIRE") f.tirePhotoConclusive = input.conclusive === true;
        const notes = str(input.notes);
        if (notes)
          f.observations.push(
            `Foto ${kind === "TIRE" ? "llanta" : kind === "PLATE" ? "placa" : "adicional"}: ${notes}`,
          );
      });
      if (!found) return { ok: false, error: "FOTO_NO_ENCONTRADA" };
      const kinds = new Set(rec.facts.photos.map((p) => p.kind));
      // Con llanta y placa se detiene la espera de evidencia (y su cierre automático).
      if (kinds.has("TIRE") && kinds.has("PLATE")) await engine.handle(caseId, { type: "EVIDENCE_RECEIVED" });
      return { ok: true };
    }
    case "start_dispatch": {
      const result = await engine.evaluateDispatch(caseId);
      return { ok: true, ...result };
    }
    case "get_case_status":
      return { ok: true, ...statusFor(await engine.get(caseId)) };
    case "escalate": {
      const reason = input.reason as EscalationReason;
      const detail = str(input.detail);
      await engine.updateFacts(caseId, (f) => {
        if (reason === "HUMAN_REQUESTED") f.humanRequested = true;
        if (reason === "CUSTOMER_UPSET") f.customerUpset = true;
        if (reason === "ACCIDENT") f.safety.accident = true;
        if (reason === "RISK_TO_PEOPLE") f.safety.riskToPeople = true;
        if (reason === "DANGEROUS_SITE") f.safety.dangerousSite = true;
      });
      const rec = await engine.get(caseId);
      if (reason !== "OTHER" && rec.workflow.phase === "PRE_DISPATCH") {
        return { ok: true, ...(await engine.evaluateDispatch(caseId)) };
      }
      const urgent = reason === "ACCIDENT" || reason === "RISK_TO_PEOPLE" || reason === "DANGEROUS_SITE";
      const transfer = reason === "HUMAN_REQUESTED" || reason === "CUSTOMER_UPSET";
      const r = await engine.handle(caseId, {
        type: "OPEN_ESCALATION",
        kind: urgent ? "URGENT" : transfer ? "TRANSFER" : "DECISION",
        reason,
        ...(detail ? { detail } : {}),
      });
      return { ok: !r.rejected, outcome: r.rejected ?? "ESCALATED" };
    }
    case "add_observation": {
      const text = str(input.text);
      if (!text) return { ok: false, error: "TEXTO_VACIO" };
      await engine.updateFacts(caseId, (f) => {
        f.observations.push(text);
        if (input.client_attributable === true) f.clientAttributableCause = text;
      });
      return { ok: true };
    }
    case "confirm_resolution": {
      const r = await engine.handle(caseId, { type: "DRIVER_CONFIRMATION", rolling: input.rolling === true });
      return { ok: !r.rejected, outcome: r.rejected ?? "REGISTRADO" };
    }
    case "cancel_case": {
      const r = await engine.handle(caseId, { type: "CANCEL", reason: str(input.reason) ?? "conductor" });
      return { ok: !r.rejected, outcome: r.rejected ?? "CANCELADO" };
    }
    default:
      return { ok: false, error: "HERRAMIENTA_DESCONOCIDA" };
  }
}

function applyIncident(f: CaseFacts, i: Input): void {
  const incident = str(i.incident_type);
  if (incident) f.incidentType = incident;
  const summary = str(i.summary);
  if (summary) f.incidentSummary = summary;
  const pos = str(i.tire_position);
  if (pos) f.tirePosition = pos;
  const size = str(i.tire_size);
  if (size) f.tireSize = size;
  const spare = bool(i.has_spare);
  if (spare !== undefined) f.hasSpare = spare;
  const safe = bool(i.safe_location);
  if (safe !== undefined) f.safeLocation = safe;
  const load = str(i.passengers_or_cargo);
  if (load) f.passengersOrCargo = load;
  const ref = str(i.address_or_reference);
  if (ref && f.location) f.location.reference = ref;
  else if (ref) f.observations.push(`Referencia de ubicación: ${ref}`);
  // Los hechos de seguridad solo se encienden: un "no" posterior no borra un riesgo reportado.
  if (bool(i.accident)) f.safety.accident = true;
  if (bool(i.risk_to_people)) f.safety.riskToPeople = true;
  if (bool(i.dangerous_site)) f.safety.dangerousSite = true;
}

/** Resumen del caso para el modelo: lo que ya se sabe y lo que falta. Sin teléfonos. */
export function snapshot(rec: CaseRecord): Record<string, unknown> {
  const f = rec.facts;
  return {
    orden: rec.orderNumber,
    estado: rec.workflow.status,
    placa: f.plate ?? null,
    placaValidada: f.vehicleCheck,
    cliente: f.clientName ?? null,
    ubicacion: f.location ? "compartida" : "falta",
    novedad: f.incidentType ?? null,
    posicion: f.tirePosition ?? null,
    repuesto: f.hasSpare ?? null,
    sitioSeguro: f.safeLocation ?? null,
    pasajerosOCarga: f.passengersOrCargo ?? null,
    servicio: f.serviceName ?? (f.serviceCheck === "OUT_OF_CATALOG" ? OUT_OF_CATALOG : null),
    fotos: f.photos.map((p) => p.kind),
    fotosPedidas: f.photosRequestedAt !== null,
    seguridad: f.safety,
  };
}

export function statusFor(rec: CaseRecord): Record<string, unknown> {
  const w = rec.workflow;
  const a = w.assignment;
  return {
    estado: w.status,
    fase: w.phase,
    recurso: a
      ? { tipo: a.resource.type === "WORKSHOP" ? "carro taller Lorry" : "aliado", nombre: a.resource.name }
      : null,
    llegadaEstimadaMin: a?.etaSeconds !== undefined ? Math.ceil(a.etaSeconds / 60) : null,
    escalamientoAbierto: w.escalation ? w.escalation.reason : null,
    gestionadoPorCoordinador: w.phase === "HUMAN_OWNED",
  };
}
