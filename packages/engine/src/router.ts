import type { MessagingChannel } from "@lorry/channels";
import { normalizePhone, type InboundMessage } from "@lorry/domain";
import type { EtaProvider } from "@lorry/providers";
import type { WorkflowEvent } from "@lorry/rules";
import { parseButtonReply } from "@lorry/templates";
import type { CaseEngine } from "./engine.js";
import type { CaseRecord, CaseRepository, ContactActivity, Logger, ParticipantIndex } from "./types.js";

/** Guarda fotos en el bucket de medios y devuelve la llave (ADR-0005, retención en el runbook). */
export interface MediaStore {
  save(params: {
    caseId: string;
    kind: string;
    data: Uint8Array;
    mimeType: string;
    at: number;
  }): Promise<string>;
}

export type RouteOutcome =
  /** Respuesta de un recurso o coordinador, resuelta sin LLM. */
  | { handled: true; caseId?: string; note: string }
  /** Mensaje del conductor (o desconocido): lo atiende la conversación con el agente. */
  | { handled: false; phone: string };

export interface RouterDeps {
  engine: CaseEngine;
  repo: CaseRepository;
  participants: ParticipantIndex;
  activity: ContactActivity;
  channel: MessagingChannel;
  media: MediaStore;
  eta: EtaProvider;
  now: () => number;
  logger: Logger;
}

/**
 * Enrutador determinista (ADR-0010): botones, ubicaciones y fotos de carros talleres, aliados y
 * coordinadores van directo al motor. El LLM solo conversa con el conductor.
 */
export class InboundRouter {
  constructor(private readonly d: RouterDeps) {}

  async route(msg: InboundMessage): Promise<RouteOutcome> {
    const phone = normalizePhone(msg.from) ?? msg.from;
    await this.d.activity.recordInbound(phone, msg.timestamp);

    if (msg.content.type === "interactive") {
      const reply = parseButtonReply(msg.content.replyId);
      if (reply) return this.routeButton(phone, reply);
    }

    const caseId = await this.d.participants.get(phone);
    if (!caseId) return { handled: false, phone };
    const rec = await this.d.repo.get(caseId);
    if (!rec || rec.workflow.phase === "DONE" || rec.driverPhone === phone) return { handled: false, phone };
    return this.routeParticipant(phone, rec, msg);
  }

  private async routeButton(
    phone: string,
    reply: NonNullable<ReturnType<typeof parseButtonReply>>,
  ): Promise<RouteOutcome> {
    const rec = await this.d.repo.getByOrder(reply.order);
    if (!rec) return { handled: true, note: "UNKNOWN_ORDER" };
    const e = this.d.engine;
    const id = rec.caseId;
    const isDriver = rec.driverPhone === phone;
    const toEvent = (event: WorkflowEvent) =>
      e
        .handle(id, event)
        .then((r) => ({ handled: true as const, caseId: id, note: r.rejected ?? event.type }));
    switch (reply.kind) {
      case "WORKSHOP_AVAILABILITY":
        return toEvent({ type: "WORKSHOP_REPLY", phone, available: reply.available });
      case "WORKSHOP_ORDER":
        return toEvent({ type: "WORKSHOP_ORDER_REPLY", phone, accepted: reply.accepted });
      case "ALLY_ORDER":
        return toEvent({ type: "ALLY_REPLY", phone, accepted: reply.accepted });
      case "STAFF_OPTION":
        return toEvent({ type: "STAFF_DECISION", phone, optionId: reply.optionId });
      case "RESOURCE_ARRIVED":
        return toEvent({ type: "RESOURCE_ARRIVED", phone });
      case "DRIVER_CONFIRMATION":
        if (!isDriver) return { handled: true, caseId: id, note: "NOT_DRIVER" };
        return toEvent({ type: "DRIVER_CONFIRMATION", rolling: reply.rolling });
      case "DRIVER_RATING":
        if (!isDriver) return { handled: true, caseId: id, note: "NOT_DRIVER" };
        return toEvent({ type: "DRIVER_RATING", rating: reply.rating });
      case "STAFF_SHOW_OPTIONS":
        return {
          handled: true,
          caseId: id,
          note: (await e.showEscalation(id, phone)) ? "OPTIONS_SENT" : "NO_OPTIONS",
        };
      case "VIEW":
        return {
          handled: true,
          caseId: id,
          note: (await e.resendPending(id, phone)) ? "RESENT" : "NOTHING_PENDING",
        };
      case "RESOURCE_ON_THE_WAY":
        await e.sendText(rec, phone, "Gracias. Avísanos con el botón «Ya llegué» cuando estés en el sitio.");
        return { handled: true, caseId: id, note: "ON_THE_WAY" };
      case "ACK":
        return { handled: true, caseId: id, note: "ACK" };
      case "REDISPATCH": {
        const r = await e.redispatchWithoutEvidence(id, phone);
        return { handled: true, caseId: "caseId" in r ? r.caseId : id, note: r.outcome };
      }
    }
  }

  private async routeParticipant(phone: string, rec: CaseRecord, msg: InboundMessage): Promise<RouteOutcome> {
    const e = this.d.engine;
    const w = rec.workflow;
    const id = rec.caseId;
    const c = msg.content;
    const isAssigned = w.assignment?.resource.phone === phone;

    if (c.type === "image" && isAssigned) {
      const media = await this.d.channel.downloadMedia(c.mediaId);
      const now = this.d.now();
      const key = await this.d.media.save({
        caseId: id,
        kind: "FINAL",
        data: media.data,
        mimeType: media.mimeType,
        at: now,
      });
      await e.updateFacts(id, (f) => f.photos.push({ kind: "FINAL", key, at: now, from: "RESOURCE" }));
      const r = await e.handle(id, { type: "FINAL_PHOTO", phone });
      return { handled: true, caseId: id, note: r.rejected ?? "FINAL_PHOTO" };
    }

    const workshop = w.workshops.find((x) => x.phone === phone);
    if (c.type === "location" && workshop && w.phase === "WORKSHOP_SEARCH" && rec.facts.location) {
      const [estimate] = await this.d.eta.estimate(
        [{ id: workshop.workshopId, point: { lat: c.lat, lng: c.lng } }],
        rec.facts.location,
      );
      const r = await e.handle(id, {
        type: "WORKSHOP_REPLY",
        phone,
        available: true,
        ...(estimate ? { etaSeconds: estimate.durationSeconds } : {}),
      });
      return { handled: true, caseId: id, note: r.rejected ?? "WORKSHOP_LOCATION" };
    }

    if (c.type === "text") {
      const answer = c.text.trim();
      const attempt = w.allyAttempts[w.allyAttempts.length - 1];
      const ally = w.allies.find((a) => a.phone === phone);
      // La plantilla de orden permite responder 1 (aceptar) o 2 (rechazar).
      if (
        (answer === "1" || answer === "2") &&
        ally &&
        attempt &&
        !attempt.outcome &&
        attempt.allyId === ally.allyId
      ) {
        const r = await e.handle(id, { type: "ALLY_REPLY", phone, accepted: answer === "1" });
        return { handled: true, caseId: id, note: r.rejected ?? "ALLY_REPLY" };
      }
    }

    if (
      w.escalation &&
      w.escalation.chain.some((s) => s.phone === phone) &&
      (await e.showEscalation(id, phone))
    ) {
      return { handled: true, caseId: id, note: "OPTIONS_SENT" };
    }
    await e.sendText(
      rec,
      phone,
      `Recibido. Para el caso #${rec.orderNumber} responde con los botones del mensaje. Si es algo distinto, comunícate con el coordinador de turno.`,
    );
    this.d.logger.info("mensaje libre de participante", { caseId: id, type: c.type });
    return { handled: true, caseId: id, note: "FREE_TEXT" };
  }
}
