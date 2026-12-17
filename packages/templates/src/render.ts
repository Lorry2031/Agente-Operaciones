import type { ListRow, OutboundMessage, ReplyButton } from "@lorry/channels";
import type { EscalationOption, EscalationReason, EscalationState, MessageIntent } from "@lorry/rules";
import { payload } from "./payloads.js";

/**
 * Convierte las intenciones del motor de reglas en mensajes de WhatsApp.
 *
 * - Con la ventana de 24 h abierta (el destinatario escribió hace menos de 24 h) se usa texto o
 *   mensajes interactivos (botones, listas).
 * - Con la ventana cerrada solo se permiten plantillas aprobadas por Meta (docs/whatsapp-templates.md).
 *
 * El LLM no interviene aquí: los mensajes a terceros son deterministas y auditables.
 */

/** Datos del caso que se muestran en los mensajes. Solo lo necesario (Ley 1581: minimización). */
export interface CaseView {
  orderNumber: string;
  plate: string;
  clientName: string;
  driverName: string;
  driverPhone: string;
  serviceName: string;
  incidentSummary: string;
  tirePosition: string;
  tireSize: string;
  /** Dirección o descripción, más enlace de mapa si hay coordenadas. */
  locationText: string;
  locationReference: string;
}

export interface RenderOptions {
  /** ¿El destinatario nos escribió en las últimas 24 h? */
  windowOpen: boolean;
}

export const TEMPLATE_LANGUAGE = "es";

export const TEMPLATES = {
  allyOrder: "lorry_orden_aliado",
  workshopAvailability: "lorry_disponibilidad_carro_taller",
  workshopOrder: "lorry_orden_carro_taller",
  approval: "lorry_aprobacion_coordinador",
  decision: "lorry_decision_coordinador",
  urgent: "lorry_escalamiento_urgente",
  reminder: "lorry_recordatorio_pendiente",
  locateWorkshops: "lorry_ubicar_carro_taller",
  closeSummary: "lorry_resumen_cierre",
  update: "lorry_actualizacion_caso",
  confirmClose: "lorry_confirmar_cierre",
  noEvidence: "lorry_cierre_sin_evidencia",
} as const;

const REASON_TEXT: Record<EscalationReason, string> = {
  ACCIDENT: "Accidente reportado",
  RISK_TO_PEOPLE: "Riesgo para personas",
  DANGEROUS_SITE: "Vehículo en sitio peligroso",
  HUMAN_REQUESTED: "El conductor pide hablar con una persona",
  CUSTOMER_UPSET: "Conductor molesto",
  PLATE_NOT_FOUND: "Placa no registrada",
  NO_ACTIVE_CONTRACT: "Placa sin contrato activo",
  OUT_OF_CATALOG: "Servicio fuera de catálogo",
  PHOTO_INCONCLUSIVE: "La foto no permite confirmar la novedad",
  NO_LOCATION: "Sin ubicación del vehículo",
  APPROVAL_REQUIRED: "Despacho requiere aprobación",
  NO_WORKSHOP_OR_ALLY: "No hay carro taller ni aliado disponible",
  ALLIES_EXHAUSTED: "Los aliados no aceptaron la orden",
  LATE_ARRIVAL: "El recurso no ha llegado",
  NO_CLOSE_CONFIRMATION: "El conductor no confirma el cierre",
  DRIVER_REPORTS_NOT_ROLLING: "El conductor dice que el vehículo no rueda",
  OTHER: "Requiere revisión",
};

export function reasonText(reason: EscalationReason, detail?: string): string {
  return detail ? `${REASON_TEXT[reason]} (${detail})` : REASON_TEXT[reason];
}

const URGENT_REASONS: ReadonlySet<EscalationReason> = new Set([
  "ACCIDENT",
  "RISK_TO_PEOPLE",
  "DANGEROUS_SITE",
]);

export const cut = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;
export const cop = (value: number): string => value.toLocaleString("es-CO", { maximumFractionDigits: 0 });

const text = (body: string): OutboundMessage => ({ type: "text", text: body });

const buttons = (body: string, items: Array<[string, string]>): OutboundMessage => ({
  type: "buttons",
  body: cut(body, 1024),
  buttons: items.map(([id, title]): ReplyButton => ({ id, title: cut(title, 20) })),
});

const template = (name: string, bodyParams: string[], quickReplyPayloads?: string[]): OutboundMessage => ({
  type: "template",
  name,
  languageCode: TEMPLATE_LANGUAGE,
  bodyParams,
  ...(quickReplyPayloads ? { quickReplyPayloads } : {}),
});

/** Texto dentro de la ventana; fuera, la plantilla genérica de actualización. */
function info(v: CaseView, o: RenderOptions, body: string): OutboundMessage {
  return o.windowOpen ? text(body) : template(TEMPLATES.update, [v.orderNumber, body]);
}

function optionDetail(opt: EscalationOption): string {
  const parts: string[] = [];
  if (opt.costCop !== undefined) parts.push(`$${cop(opt.costCop)}`);
  if (opt.etaSeconds !== undefined) parts.push(`llega en ~${Math.ceil(opt.etaSeconds / 60)} min`);
  return parts.join(" · ");
}

function escalationBody(v: CaseView, esc: EscalationState, reminder: boolean): string {
  const lines = [
    `${reminder ? "RECORDATORIO · " : ""}${esc.kind === "APPROVAL" ? "Aprobación requerida" : esc.kind === "URGENT" ? "URGENTE" : "Decisión requerida"} · Caso #${v.orderNumber}`,
    `Cliente: ${v.clientName} · Placa: ${v.plate}`,
    `Novedad: ${v.incidentSummary} · Ubicación: ${v.locationText}`,
    `Motivo: ${reasonText(esc.reason, esc.detail)}`,
  ];
  const details = esc.options
    .map((opt) => {
      const d = optionDetail(opt);
      const rec = opt.id === esc.recommendedOptionId ? " (recomendada)" : "";
      return d ? `• ${opt.label}${rec}: ${d}` : undefined;
    })
    .filter((x): x is string => x !== undefined);
  return [...lines, ...details].join("\n");
}

/** Escalamiento como mensaje interactivo: botones si caben (≤ 3), si no, lista. */
export function renderEscalationInteractive(
  v: CaseView,
  esc: EscalationState,
  reminder: boolean,
): OutboundMessage {
  const body = escalationBody(v, esc, reminder);
  if (esc.options.length <= 3) {
    return buttons(
      body,
      esc.options.map((opt) => [payload.staffOption(v.orderNumber, opt.id), opt.label]),
    );
  }
  return {
    type: "list",
    body: cut(body, 1024),
    buttonText: "Ver opciones",
    rows: esc.options.slice(0, 10).map((opt): ListRow => ({
      id: payload.staffOption(v.orderNumber, opt.id),
      title: cut(opt.label, 24),
      ...(optionDetail(opt) ? { description: cut(optionDetail(opt), 72) } : {}),
    })),
  };
}

function renderEscalation(
  v: CaseView,
  o: RenderOptions,
  esc: EscalationState,
  reminder: boolean,
): OutboundMessage {
  if (o.windowOpen) return renderEscalationInteractive(v, esc, reminder);
  const motive = reasonText(esc.reason, esc.detail);
  const o_ = v.orderNumber;
  const hasManual = esc.options.some((x) => x.kind === "MANUAL");
  if (esc.kind === "URGENT") {
    return template(
      TEMPLATES.urgent,
      [o_, v.driverName, motive, v.plate, v.locationText],
      [payload.staffOption(o_, "MAN")],
    );
  }
  if (esc.kind === "APPROVAL") {
    const rec = esc.options.find((x) => x.id === esc.recommendedOptionId) ?? esc.options[0]!;
    const recText = [rec.label, optionDetail(rec)].filter(Boolean).join(" · ");
    return template(
      TEMPLATES.approval,
      [o_, v.clientName, v.plate, v.incidentSummary, v.locationText, motive, recText],
      [payload.staffOption(o_, rec.id), payload.staffShowOptions(o_), payload.staffOption(o_, "MAN")],
    );
  }
  return template(
    TEMPLATES.decision,
    [o_, v.clientName, v.plate, motive],
    hasManual
      ? [payload.staffShowOptions(o_), payload.staffOption(o_, "MAN")]
      : [payload.staffShowOptions(o_)],
  );
}

function orderLines(v: CaseView, header: string, extra?: string): string {
  return [
    `${header} #${v.orderNumber}`,
    `Servicio: ${v.serviceName}${extra ? ` · ${extra}` : ""}`,
    `Vehículo: ${v.plate} · Cliente: ${v.clientName}`,
    `Llanta: posición ${v.tirePosition} · Medida: ${v.tireSize}`,
    `Ubicación: ${v.locationText} · Referencia: ${v.locationReference}`,
    `Conductor: ${v.driverName} · ${v.driverPhone}`,
    "Al terminar, envía foto de la llanta instalada y de la placa.",
  ].join("\n");
}

const RATING_ROWS: Array<[number, string]> = [
  [5, "Excelente"],
  [4, "Bueno"],
  [3, "Regular"],
  [2, "Malo"],
  [1, "Muy malo"],
];

export function renderIntent(intent: MessageIntent, v: CaseView, o: RenderOptions): OutboundMessage[] {
  const n = v.orderNumber;
  switch (intent.kind) {
    // --- Carros talleres y aliados -------------------------------------------------------------
    case "WORKSHOP_AVAILABILITY_QUERY":
      return [
        o.windowOpen
          ? buttons(
              `Servicio Lorry #${n}: ${v.serviceName} para el vehículo ${v.plate} en ${v.locationText}.\n¿Estás disponible para atenderlo?`,
              [
                [payload.workshopAvailability(n, true), "Disponible"],
                [payload.workshopAvailability(n, false), "No disponible"],
              ],
            )
          : template(
              TEMPLATES.workshopAvailability,
              [n, v.serviceName, v.plate, v.locationText],
              [payload.workshopAvailability(n, true), payload.workshopAvailability(n, false)],
            ),
      ];
    case "WORKSHOP_LOCATION_REQUEST":
      return [
        {
          type: "location_request",
          body: `Gracias. Comparte tu ubicación actual para calcular cuánto tardas en llegar al servicio #${n}.`,
        },
      ];
    case "RESOURCE_REMINDER":
      return [
        o.windowOpen
          ? text(
              `Recordatorio: tienes pendiente el servicio Lorry #${n} (${v.serviceName}, ${v.plate}). Por favor responde; hay un vehículo detenido esperando.`,
            )
          : template(TEMPLATES.reminder, [n, `${v.serviceName}, ${v.plate}`], [payload.view(n)]),
      ];
    case "DIRECTOR_LOCATE_WORKSHOPS":
      return [
        o.windowOpen
          ? text(
              `Caso #${n}: ningún carro taller ha respondido en ${intent.minutesWaited} minutos (${v.serviceName}, ${v.plate}). ¿Puedes ubicar al equipo? Si no hay respuesta, se asignará un aliado a los ${intent.allyAtMinute} minutos.`,
            )
          : template(
              TEMPLATES.locateWorkshops,
              [n, String(intent.minutesWaited), `${v.serviceName}, ${v.plate}`, String(intent.allyAtMinute)],
              [payload.ack(n)],
            ),
      ];
    case "WORKSHOP_NOT_NEEDED":
      return [info(v, o, `Gracias. El servicio #${n} ya quedó asignado, no es necesario que te desplaces.`)];
    case "WORKSHOP_ORDER":
      return [
        o.windowOpen
          ? buttons(orderLines(v, "ORDEN LORRY"), [
              [payload.workshopOrder(n, true), "Voy en camino"],
              [payload.workshopOrder(n, false), "No puedo"],
            ])
          : template(
              TEMPLATES.workshopOrder,
              [
                n,
                v.serviceName,
                v.plate,
                v.clientName,
                v.tirePosition,
                v.tireSize,
                v.locationText,
                v.locationReference,
                v.driverName,
                v.driverPhone,
              ],
              [payload.workshopOrder(n, true), payload.workshopOrder(n, false)],
            ),
      ];
    case "ALLY_ORDER":
      return [
        o.windowOpen
          ? buttons(orderLines(v, "ORDEN LORRY", `Tarifa: $${cop(intent.tariffCop)}`), [
              [payload.allyOrder(n, true), "Aceptar"],
              [payload.allyOrder(n, false), "Rechazar"],
            ])
          : template(
              TEMPLATES.allyOrder,
              [
                n,
                v.serviceName,
                cop(intent.tariffCop),
                v.plate,
                v.clientName,
                v.tirePosition,
                v.tireSize,
                v.locationText,
                v.locationReference,
                v.driverName,
                v.driverPhone,
              ],
              [payload.allyOrder(n, true), payload.allyOrder(n, false)],
            ),
      ];
    case "ORDER_EXPIRED":
      return [
        info(
          v,
          o,
          `La orden #${n} ya fue reasignada. Gracias por tu respuesta; te tendremos en cuenta para el próximo servicio.`,
        ),
      ];
    case "RESOURCE_STATUS_QUERY":
      return [
        o.windowOpen
          ? buttons(`Servicio #${n}: el conductor sigue esperando. ¿Ya llegaste?`, [
              [payload.arrived(n), "Ya llegué"],
              [payload.onTheWay(n), "Sigo en camino"],
            ])
          : template(
              TEMPLATES.reminder,
              [n, `confirma si ya llegaste al vehículo ${v.plate}`],
              [payload.view(n)],
            ),
      ];
    case "RESOURCE_FINAL_PHOTO_REMINDER":
      return [
        info(
          v,
          o,
          `Servicio #${n}: cuando termines, envía la foto de la llanta instalada y de la placa para cerrar el caso.`,
        ),
      ];
    case "RESOURCE_DRIVER_NOT_ROLLING":
      return [
        info(
          v,
          o,
          `Servicio #${n}: el conductor reporta que el vehículo todavía no rueda. Por favor revisa de nuevo.`,
        ),
      ];
    case "RESOURCE_CASE_CLOSED":
      return [info(v, o, `Servicio #${n} cerrado. ¡Gracias por tu trabajo!`)];
    case "RESOURCE_CASE_CANCELLED":
      return [info(v, o, `El servicio #${n} fue cancelado. No es necesario que continúes.`)];

    // --- Coordinadores ---------------------------------------------------------------------------
    case "STAFF_ESCALATION":
      return [renderEscalation(v, o, intent.escalation, intent.reminder)];
    case "STAFF_ALERT": {
      const motive = reasonText(intent.reason, intent.detail);
      if (!o.windowOpen && URGENT_REASONS.has(intent.reason)) {
        return [
          template(TEMPLATES.urgent, [n, v.driverName, motive, v.plate, v.locationText], [payload.ack(n)]),
        ];
      }
      return [
        info(v, o, `Aviso caso #${n} (${v.plate}, ${v.clientName}): ${motive}. El servicio sigue en curso.`),
      ];
    }
    case "STAFF_DECISION_ACK":
      return [text(`Listo, caso #${n}: ${intent.optionLabel}.`)];
    case "STAFF_ALREADY_RESOLVED":
      return [text(`El caso #${n} no tiene decisiones pendientes; ya fue resuelto.`)];

    // --- Conductor -------------------------------------------------------------------------------
    case "DRIVER_UPDATE": {
      const body = {
        SEARCHING:
          "Seguimos gestionando tu servicio; ya contactamos al equipo técnico. Te aviso apenas confirme.",
        APPROVAL: "Estamos confirmando la autorización del servicio. Te aviso en cuanto quede listo.",
        ESCALATED: "Un coordinador de Lorry está revisando tu caso. Seguimos pendientes de ti.",
      }[intent.stage];
      return [info(v, o, body)];
    }
    case "DRIVER_CONTINUE":
      return [info(v, o, "Listo, seguimos con tu caso.")];
    case "DRIVER_REASSIGNING":
      return [info(v, o, "Vamos a asignarte otro técnico para atenderte. Te aviso apenas confirme.")];
    case "DRIVER_ASSIGNED": {
      const who =
        intent.resourceType === "WORKSHOP"
          ? `el carro taller de Lorry (${intent.resourceName})`
          : intent.resourceName;
      const eta =
        intent.etaMinutes !== null ? ` Tiempo estimado de llegada: unos ${intent.etaMinutes} min.` : "";
      return [info(v, o, `Ya va en camino ${who}.${eta} Su número: ${intent.resourcePhone}.`)];
    }
    case "DRIVER_DELAY":
      return [
        info(
          v,
          o,
          "El técnico está tardando más de lo previsto. Ya le escribimos para confirmar por dónde va.",
        ),
      ];
    case "DRIVER_RESOURCE_ARRIVED":
      return [info(v, o, "El técnico reporta que ya llegó al sitio.")];
    case "DRIVER_CONFIRM_ROLLING": {
      const body = `${intent.reminder ? "Te recuerdo: " : ""}el técnico reporta el servicio terminado. ¿Tu vehículo ya está rodando bien?`;
      return [
        o.windowOpen
          ? buttons(body, [
              [payload.driverConfirmation(n, true), "Sí, ya rueda"],
              [payload.driverConfirmation(n, false), "No"],
            ])
          : template(
              TEMPLATES.confirmClose,
              [n],
              [payload.driverConfirmation(n, true), payload.driverConfirmation(n, false)],
            ),
      ];
    }
    case "DRIVER_NOT_ROLLING_ACK":
      return [info(v, o, "Entendido. Ya le avisé al técnico y al coordinador para revisarlo de inmediato.")];
    case "DRIVER_RATING_REQUEST":
      return [
        o.windowOpen
          ? {
              type: "list",
              body: `Tu caso #${n} quedó cerrado. ¿Cómo calificas el servicio?`,
              buttonText: "Calificar",
              rows: RATING_ROWS.map(([value, title]) => ({
                id: payload.rating(n, value),
                title: `${value} · ${title}`,
              })),
            }
          : template(TEMPLATES.update, [n, "Tu caso quedó cerrado. ¡Gracias por avisarnos!"]),
      ];
    case "DRIVER_CLOSED":
      return [info(v, o, `Tu caso #${n} quedó cerrado. ¡Gracias por avisarnos y buen viaje!`)];
    case "DRIVER_HUMAN_HANDLING":
      return [
        info(
          v,
          o,
          `${intent.staffName ? `${intent.staffName}, de Lorry,` : "Un coordinador de Lorry"} va a gestionar tu caso directamente. Puedes seguir escribiendo por aquí.`,
        ),
      ];
    case "DRIVER_CANCELLED":
      return [info(v, o, `Tu caso #${n} quedó cancelado. Si necesitas algo más, escríbenos por aquí.`)];
    case "DRIVER_EVIDENCE_REMINDER":
      return [
        info(
          v,
          o,
          `Para enviarte el técnico necesitamos una foto de la llanta y otra de la placa. Si no las recibimos en ${intent.closeInMinutes} min, tendremos que cerrar la solicitud #${n}.`,
        ),
      ];
    case "DRIVER_CLOSED_NO_EVIDENCE":
      return [
        info(
          v,
          o,
          `Cerramos la solicitud #${n} porque no recibimos las fotos. Ya le avisamos a un coordinador de Lorry. Si aún necesitas ayuda, escríbenos y abrimos una nueva.`,
        ),
      ];
  }
}

/**
 * Reporte a los coordinadores cuando un caso se cierra sin las fotos de llanta y placa. Reemplaza al
 * resumen de cierre (no hubo servicio) y trae el botón «Despachar igual» por si el coordinador sabe
 * algo que justifica atenderlo (por ejemplo, el conductor no tiene cámara).
 */
export function renderNoEvidenceReport(v: CaseView, o: RenderOptions): OutboundMessage {
  const n = v.orderNumber;
  if (o.windowOpen) {
    return buttons(
      `Caso #${n} cerrado sin evidencia: el conductor ${v.driverName} (${v.driverPhone}) no envió las fotos de llanta y placa.\nVehículo ${v.plate} · ${v.clientName}\nNovedad: ${v.incidentSummary}\nUbicación: ${v.locationText}`,
      [
        [payload.redispatch(n), "Despachar igual"],
        [payload.ack(n), "Enterado"],
      ],
    );
  }
  return template(
    TEMPLATES.noEvidence,
    [n, v.driverName, v.driverPhone, v.plate, v.incidentSummary, v.locationText],
    [payload.redispatch(n), payload.ack(n)],
  );
}
