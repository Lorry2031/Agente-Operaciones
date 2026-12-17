import type { MessagingChannel, OutboundMessage, VoiceChannel } from "@lorry/channels";
import type { CatalogEntry, Staff } from "@lorry/domain";
import { nearestByStraightLine, type DirectoryProvider, type EtaProvider } from "@lorry/providers";
import {
  buildEscalationChain,
  decide,
  dispatchReadiness,
  initialWorkflowState,
  rankAllies,
  triage,
  workshopTariff,
  type EscalationKind,
  type MissingItem,
  type WorkflowAction,
  type WorkflowEvent,
  type WorkflowResult,
  type EscalationReason,
} from "@lorry/rules";
import {
  renderCloseSummary,
  renderEscalationInteractive,
  renderIntent,
  renderNoEvidenceReport,
} from "@lorry/templates";
import {
  VersionConflictError,
  emptyFacts,
  type CaseFacts,
  type CaseRecord,
  type CaseRepository,
  type ConfigSource,
  type ContactActivity,
  type Logger,
  type MetricEvent,
  type MetricsPublisher,
  type ParticipantIndex,
  type WakeScheduler,
} from "./types.js";
import { buildCaseView, buildCloseSummary } from "./view.js";

/**
 * Motor de casos: carga el caso, llama al reductor puro (`decide`), guarda con control de versión y
 * ejecuta las acciones (mensajes, llamadas, resumen, métricas). Es el mismo código en AWS y en el
 * simulador; solo cambian los adaptadores (ADR-0003, ADR-0009).
 *
 * Orden: primero se guarda, luego se envía. Si dos eventos del mismo caso compiten, el perdedor
 * recarga y vuelve a decidir sobre el estado nuevo, así nunca se envían mensajes de una decisión
 * descartada. El costo es que una falla entre guardar y enviar pierde mensajes: se registra y alarma.
 */

export interface EngineDeps {
  repo: CaseRepository;
  channel: MessagingChannel;
  voice: VoiceChannel;
  activity: ContactActivity;
  participants: ParticipantIndex;
  scheduler: WakeScheduler;
  metrics: MetricsPublisher;
  config: ConfigSource;
  directory: DirectoryProvider;
  eta: EtaProvider;
  now: () => number;
  logger: Logger;
}

export interface HandleResult {
  record: CaseRecord;
  rejected?: string;
}

export type RedispatchResult =
  | { outcome: "REDISPATCHED"; caseId: string; evaluation: DispatchEvaluation }
  | { outcome: "DRIVER_HAS_OPEN_CASE"; caseId: string }
  | { outcome: "NOT_STAFF" }
  | { outcome: "NOT_CLOSED_FOR_EVIDENCE" };

export type DispatchEvaluation =
  | { outcome: "DISPATCHED" }
  | { outcome: "ALREADY_DISPATCHED" }
  | { outcome: "ESCALATED"; reason: EscalationReason; kind: EscalationKind }
  | { outcome: "MISSING"; missing: MissingItem[] };

const WINDOW_MS = 24 * 3600 * 1000;
const MAX_ATTEMPTS = 3;

export class CaseEngine {
  constructor(private readonly d: EngineDeps) {}

  /** Caso abierto del conductor o uno nuevo. */
  async openCase(driverPhone: string): Promise<{ record: CaseRecord; created: boolean }> {
    const existing = await this.d.repo.getOpenByDriver(driverPhone);
    if (existing) return { record: existing, created: false };
    const now = this.d.now();
    const orderNumber = await this.d.repo.nextOrderNumber();
    const staff = buildEscalationChain(await this.d.directory.listStaff());
    const caseId = `C-${orderNumber}`;
    const record: CaseRecord = {
      caseId,
      orderNumber,
      driverPhone,
      version: 1,
      createdAt: now,
      updatedAt: now,
      workflow: initialWorkflowState({ caseId, now, staff }),
      facts: emptyFacts(),
      wakeAt: null,
      statusHistory: [{ status: "NUEVO", at: now }],
    };
    const cfg = await this.d.config.get();
    record.wakeAt = decide(record.workflow, { type: "TIMER" }, { config: cfg, now }).wakeAt;
    await this.d.repo.create(record);
    await this.d.scheduler.schedule(record, null);
    await this.d.metrics.publish([this.metric(record, "CASE_OPENED", now)]);
    return { record, created: true };
  }

  /** Actualiza los hechos reunidos por la conversación (sin pasar por el reductor). */
  async updateFacts(caseId: string, mutate: (facts: CaseFacts) => void): Promise<CaseRecord> {
    for (let attempt = 1; ; attempt++) {
      const rec = await this.mustGet(caseId);
      const next: CaseRecord = {
        ...rec,
        facts: structuredClone(rec.facts),
        version: rec.version + 1,
        updatedAt: this.d.now(),
      };
      mutate(next.facts);
      try {
        await this.d.repo.save(next);
        return next;
      } catch (err) {
        if (!(err instanceof VersionConflictError) || attempt >= MAX_ATTEMPTS) throw err;
      }
    }
  }

  async handle(caseId: string, event: WorkflowEvent): Promise<HandleResult> {
    for (let attempt = 1; ; attempt++) {
      const rec = await this.mustGet(caseId);
      const cfg = await this.d.config.get();
      const now = this.d.now();
      const res = decide(rec.workflow, event, { config: cfg, now });
      const next = this.applyResult(rec, res, now);
      try {
        await this.d.repo.save(next);
      } catch (err) {
        if (err instanceof VersionConflictError && attempt < MAX_ATTEMPTS) continue;
        throw err;
      }
      const followUps = await this.execute(next, res.actions, now);
      await this.d.scheduler.schedule(next, rec.wakeAt);
      if (res.rejected)
        this.d.logger.info("evento no aplicado", { caseId, event: event.type, reason: res.rejected });
      for (const f of followUps) await f();
      return res.rejected ? { record: next, rejected: res.rejected } : { record: next };
    }
  }

  /**
   * Revisa si ya se puede despachar: primero el triage (seguridad, persona, datos del negocio),
   * luego los datos mínimos. Si está listo arma la lista de recursos y arranca la secuencia 3.5.
   */
  async evaluateDispatch(caseId: string): Promise<DispatchEvaluation> {
    const rec = await this.mustGet(caseId);
    if (rec.workflow.phase !== "PRE_DISPATCH") return { outcome: "ALREADY_DISPATCHED" };
    const cfg = await this.d.config.get();
    const now = this.d.now();
    const f = rec.facts;
    const overrides = rec.workflow.overrides;

    const t = triage({
      safety: f.safety,
      humanRequested: f.humanRequested,
      customerUpset: f.customerUpset,
      vehicle: f.vehicleCheck,
      service: f.serviceCheck,
      tirePhotoConclusive: f.tirePhotoConclusive,
      overrides,
    });
    if (t.action !== "PROCEED") {
      const kind: EscalationKind =
        t.action === "ESCALATE_URGENT" ? "URGENT" : t.action === "TRANSFER" ? "TRANSFER" : "DECISION";
      await this.handle(caseId, { type: "OPEN_ESCALATION", kind, reason: t.reason });
      return { outcome: "ESCALATED", reason: t.reason, kind };
    }

    const readiness = dispatchReadiness(
      {
        vehicle: f.vehicleCheck,
        service: f.serviceCheck,
        hasLocation: !!f.location,
        incidentType: !!f.incidentType,
        tirePosition: !!f.tirePosition,
        hasSpareKnown: f.hasSpare !== undefined,
        safeLocationKnown: f.safeLocation !== undefined,
        passengersOrCargoKnown: f.passengersOrCargo !== undefined,
        hasTirePhoto: f.photos.some((p) => p.kind === "TIRE"),
        hasPlatePhoto: f.photos.some((p) => p.kind === "PLATE"),
        evidenceWaived: f.evidenceWaivedBy !== undefined,
        overrides,
      },
      cfg,
    );
    if (!readiness.ready) {
      // Sin fotos no se despacha: corre la espera (recordatorio y cierre sin evidencia).
      if (readiness.onlyPhotosMissing) {
        await this.handle(caseId, { type: "AWAITING_EVIDENCE", since: f.photosRequestedAt ?? now });
      }
      return { outcome: "MISSING", missing: readiness.missing };
    }

    const serviceCode = f.serviceCode!;
    const location = f.location!;
    const catalog: CatalogEntry[] = await this.d.directory.getCatalogEntries(serviceCode);
    const workshops = await this.d.directory.listActiveWorkshops();
    const allies = (await this.d.directory.listActiveAllies()).filter((a) => a.active);
    const nearest = nearestByStraightLine(
      allies.map((a) => ({ id: a.allyId, point: a.location })),
      location,
      cfg.allySearch.etaCandidates,
    );
    const etas = new Map(
      (await this.d.eta.estimate(nearest, location)).map((e) => [
        e.destinationId,
        { etaSeconds: e.durationSeconds, distanceMeters: e.distanceMeters },
      ]),
    );
    const staff: Staff[] = await this.d.directory.listStaff();
    await this.handle(caseId, {
      type: "START_DISPATCH",
      serviceCode,
      isTireChange: f.isTireChange || catalog.some((c) => c.isTireChange),
      dispatchWithoutPhotos: readiness.dispatchWithoutPhotos,
      workshops: workshops
        .filter((w) => w.active)
        .map((w) => ({ workshopId: w.workshopId, name: w.name, phone: w.driverPhone })),
      workshopTariff: workshopTariff(catalog),
      allies: rankAllies(allies, catalog, etas, cfg),
      staff: buildEscalationChain(staff),
    });
    return { outcome: "DISPATCHED" };
  }

  /** "Ver opciones": reenvía el escalamiento abierto como lista interactiva. */
  async showEscalation(caseId: string, phone: string): Promise<boolean> {
    const rec = await this.mustGet(caseId);
    const esc = rec.workflow.escalation;
    if (!esc || !esc.chain.some((s) => s.phone === phone)) return false;
    await this.send(rec, phone, renderEscalationInteractive(buildCaseView(rec), esc, false));
    return true;
  }

  /** "Ver servicio": reenvía lo que el recurso tiene pendiente por responder. */
  async resendPending(caseId: string, phone: string): Promise<boolean> {
    const rec = await this.mustGet(caseId);
    const w = rec.workflow;
    const view = buildCaseView(rec);
    const open = { windowOpen: true };
    const ws = w.workshops.find((x) => x.phone === phone);
    if (ws && w.phase === "WORKSHOP_SEARCH" && ws.status === "PENDING") {
      return this.sendAll(rec, phone, renderIntent({ kind: "WORKSHOP_AVAILABILITY_QUERY" }, view, open));
    }
    const attempt = w.allyAttempts[w.allyAttempts.length - 1];
    const ally = w.allies.find((a) => a.phone === phone);
    if (ally && attempt && !attempt.outcome && attempt.allyId === ally.allyId) {
      return this.sendAll(
        rec,
        phone,
        renderIntent({ kind: "ALLY_ORDER", tariffCop: ally.tariff.tariffCop }, view, open),
      );
    }
    if (w.assignment?.resource.phone === phone && w.phase === "EN_ROUTE") {
      return this.sendAll(rec, phone, renderIntent({ kind: "RESOURCE_STATUS_QUERY" }, view, open));
    }
    return false;
  }

  /** Texto libre a un tercero (ej. "usa los botones"), respetando la ventana de 24 h. */
  async sendText(rec: CaseRecord, phone: string, text: string): Promise<void> {
    await this.send(rec, phone, { type: "text", text });
  }

  /** Mensaje directo (lo usa la conversación con el conductor: respuestas del agente, pedir ubicación). */
  async sendMessage(rec: CaseRecord, phone: string, message: OutboundMessage): Promise<void> {
    await this.send(rec, phone, message);
  }

  async get(caseId: string): Promise<CaseRecord> {
    return this.mustGet(caseId);
  }

  /**
   * «Despachar igual»: un coordinador autoriza el servicio de un caso cerrado sin evidencia. El caso
   * cerrado no se reabre (los estados terminales son definitivos y su ciclo ya terminó): se abre uno
   * nuevo con los mismos datos, marcado como autorizado sin fotos y enlazado al anterior.
   */
  async redispatchWithoutEvidence(caseId: string, staffPhone: string): Promise<RedispatchResult> {
    const old = await this.mustGet(caseId);
    const staff = old.workflow.staff.find((s) => s.phone === staffPhone);
    if (!staff) return { outcome: "NOT_STAFF" };
    if (old.workflow.closeReason !== "NO_EVIDENCE") return { outcome: "NOT_CLOSED_FOR_EVIDENCE" };
    const { record, created } = await this.openCase(old.driverPhone);
    if (!created) {
      await this.sendText(old, staffPhone, `El conductor ya tiene abierta la orden #${record.orderNumber}.`);
      return { outcome: "DRIVER_HAS_OPEN_CASE", caseId: record.caseId };
    }
    await this.updateFacts(record.caseId, (f) => {
      Object.assign(f, structuredClone(old.facts));
      f.evidenceWaivedBy = staff.name;
      f.previousCaseId = old.caseId;
    });
    await this.handle(record.caseId, { type: "CONVERSATION_PROGRESS", status: "DIAGNOSTICANDO" });
    const evaluation = await this.evaluateDispatch(record.caseId);
    await this.sendText(
      old,
      staffPhone,
      `Listo: se abrió la orden #${record.orderNumber} sin fotos, autorizada por ${staff.name}.`,
    );
    const fresh = await this.mustGet(record.caseId);
    await this.sendText(
      fresh,
      fresh.driverPhone,
      `Un coordinador de Lorry autorizó tu servicio (orden #${fresh.orderNumber}). Ya estamos buscando el técnico más cercano.`,
    );
    return { outcome: "REDISPATCHED", caseId: record.caseId, evaluation };
  }

  // -------------------------------------------------------------------------------------------

  private async mustGet(caseId: string): Promise<CaseRecord> {
    const rec = await this.d.repo.get(caseId);
    if (!rec) throw new Error(`Caso no encontrado: ${caseId}`);
    return rec;
  }

  private applyResult(rec: CaseRecord, res: WorkflowResult, now: number): CaseRecord {
    const statusHistory = [...rec.statusHistory];
    for (const a of res.actions)
      if (a.type === "SET_STATUS") statusHistory.push({ status: a.status, at: now });
    return {
      ...rec,
      workflow: res.state,
      wakeAt: res.wakeAt,
      version: rec.version + 1,
      updatedAt: now,
      statusHistory,
    };
  }

  private metric(rec: CaseRecord, type: string, at: number, data?: Record<string, unknown>): MetricEvent {
    return data
      ? { type, caseId: rec.caseId, orderNumber: rec.orderNumber, at, data }
      : { type, caseId: rec.caseId, orderNumber: rec.orderNumber, at };
  }

  private async windowOpen(phone: string, now: number): Promise<boolean> {
    const last = await this.d.activity.lastInboundAt(phone);
    return last !== null && now - last < WINDOW_MS;
  }

  private async send(rec: CaseRecord, phone: string, message: OutboundMessage): Promise<void> {
    try {
      const result = await this.d.channel.send(phone, message);
      if (result.status === "blocked")
        this.d.logger.warn("envío bloqueado", { caseId: rec.caseId, reason: result.reason });
    } catch (err) {
      // Un envío fallido no detiene el caso: el temporizador siguiente reintenta por su lado.
      this.d.logger.error("falló el envío", { caseId: rec.caseId, error: String(err) });
      await this.d.metrics.publish([this.metric(rec, "SEND_FAILED", this.d.now())]);
    }
  }

  private async sendAll(rec: CaseRecord, phone: string, messages: OutboundMessage[]): Promise<true> {
    for (const m of messages) await this.send(rec, phone, m);
    return true;
  }

  /** Ejecuta las acciones; devuelve trabajo a hacer después de programar el despertador. */
  private async execute(
    rec: CaseRecord,
    actions: WorkflowAction[],
    now: number,
  ): Promise<Array<() => Promise<unknown>>> {
    const view = buildCaseView(rec);
    const metrics: MetricEvent[] = [];
    const followUps: Array<() => Promise<unknown>> = [];
    for (const a of actions) {
      switch (a.type) {
        case "MESSAGE": {
          const phone = a.to.kind === "DRIVER" ? rec.driverPhone : a.to.phone;
          if (a.to.kind === "PHONE") await this.d.participants.set(phone, rec.caseId);
          const messages = renderIntent(a.intent, view, { windowOpen: await this.windowOpen(phone, now) });
          for (const m of messages) await this.send(rec, phone, m);
          break;
        }
        case "CALL": {
          await this.d.voice.placeCall({
            to: a.to,
            message: `Tienes un servicio pendiente de Lorry, caso ${rec.orderNumber}. Revisa WhatsApp, por favor.`,
            correlationId: rec.orderNumber,
          });
          metrics.push(this.metric(rec, "CALL_REQUESTED", now, { purpose: a.purpose }));
          break;
        }
        case "SET_STATUS":
          metrics.push(this.metric(rec, "STATUS_CHANGED", now, { status: a.status }));
          break;
        case "LOG":
          metrics.push(this.metric(rec, a.event, now, a.data));
          break;
        case "ALERT":
          this.d.logger.error("alerta operativa", { caseId: rec.caseId, code: a.code });
          metrics.push(this.metric(rec, "ALERT", now, { code: a.code }));
          break;
        case "CLOSE_SUMMARY":
          await this.sendCloseSummary(rec, now);
          metrics.push(
            this.metric(rec, "CASE_FINISHED", now, {
              status: rec.workflow.status,
              rating: rec.workflow.rating ?? null,
            }),
          );
          break;
        case "REEVALUATE":
          followUps.push(() => this.evaluateDispatch(rec.caseId));
          break;
      }
    }
    if (metrics.length > 0) await this.d.metrics.publish(metrics);
    return followUps;
  }

  private async sendCloseSummary(rec: CaseRecord, now: number): Promise<void> {
    const summary = buildCloseSummary(rec);
    const staff = rec.workflow.staff;
    const coordinators = staff.filter((s) => s.role === "COORDINATOR");
    const targets = coordinators.length > 0 ? coordinators : staff;
    const noEvidence = rec.workflow.closeReason === "NO_EVIDENCE";
    for (const s of targets) {
      const windowOpen = await this.windowOpen(s.phone, now);
      await this.send(
        rec,
        s.phone,
        noEvidence
          ? renderNoEvidenceReport(buildCaseView(rec), { windowOpen })
          : renderCloseSummary(summary, windowOpen),
      );
    }
    const w = rec.workflow;
    const phones = new Set([
      ...staff.map((s) => s.phone),
      ...w.workshops.map((x) => x.phone),
      ...w.allies.map((x) => x.phone),
    ]);
    for (const phone of phones) await this.d.participants.clear(phone, rec.caseId);
  }
}
