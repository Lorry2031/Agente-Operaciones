import { parseConfig, type OperationalConfig } from "@lorry/domain";
import type { MediaStore } from "./router.js";
import {
  VersionConflictError,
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

/** Adaptadores en memoria para pruebas, evals y el simulador local. */

export class InMemoryCaseRepository implements CaseRepository {
  private readonly cases = new Map<string, CaseRecord>();
  private counter: number;

  constructor(firstOrder = 1000) {
    this.counter = firstOrder;
  }

  async nextOrderNumber(): Promise<string> {
    this.counter += 1;
    return String(this.counter);
  }

  async create(record: CaseRecord): Promise<void> {
    if (this.cases.has(record.caseId)) throw new Error(`Caso duplicado: ${record.caseId}`);
    this.cases.set(record.caseId, structuredClone(record));
  }

  async get(caseId: string): Promise<CaseRecord | null> {
    const r = this.cases.get(caseId);
    return r ? structuredClone(r) : null;
  }

  async getByOrder(orderNumber: string): Promise<CaseRecord | null> {
    return this.get(`C-${orderNumber}`);
  }

  async getOpenByDriver(phone: string): Promise<CaseRecord | null> {
    for (const r of this.cases.values()) {
      if (r.driverPhone === phone && r.workflow.phase !== "DONE") return structuredClone(r);
    }
    return null;
  }

  async save(record: CaseRecord): Promise<void> {
    const current = this.cases.get(record.caseId);
    if (!current || current.version !== record.version - 1) throw new VersionConflictError(record.caseId);
    this.cases.set(record.caseId, structuredClone(record));
  }

  async listOpen(): Promise<CaseRecord[]> {
    return [...this.cases.values()].filter((r) => r.workflow.phase !== "DONE").map((r) => structuredClone(r));
  }
}

export class InMemoryContactActivity implements ContactActivity {
  private readonly last = new Map<string, number>();
  async recordInbound(phone: string, at: number): Promise<void> {
    this.last.set(phone, Math.max(at, this.last.get(phone) ?? 0));
  }
  async lastInboundAt(phone: string): Promise<number | null> {
    return this.last.get(phone) ?? null;
  }
}

export class InMemoryParticipantIndex implements ParticipantIndex {
  private readonly map = new Map<string, string>();
  async set(phone: string, caseId: string): Promise<void> {
    this.map.set(phone, caseId);
  }
  async get(phone: string): Promise<string | null> {
    return this.map.get(phone) ?? null;
  }
  async clear(phone: string, caseId: string): Promise<void> {
    if (this.map.get(phone) === caseId) this.map.delete(phone);
  }
}

/** Despertador local: el simulador avanza el reloj virtual y dispara los casos vencidos. */
export class LocalWakeScheduler implements WakeScheduler {
  readonly wakes = new Map<string, number>();
  async schedule(record: CaseRecord): Promise<void> {
    if (record.wakeAt === null) this.wakes.delete(record.caseId);
    else this.wakes.set(record.caseId, record.wakeAt);
  }
  /** Casos cuyo despertador vence a más tardar en `now`, del más temprano al más tardío. */
  due(now: number): Array<{ caseId: string; at: number }> {
    return [...this.wakes.entries()]
      .filter(([, at]) => at <= now)
      .map(([caseId, at]) => ({ caseId, at }))
      .sort((a, b) => a.at - b.at);
  }
  next(): number | null {
    const all = [...this.wakes.values()];
    return all.length > 0 ? Math.min(...all) : null;
  }
}

export class InMemoryMetrics implements MetricsPublisher {
  readonly events: MetricEvent[] = [];
  async publish(events: MetricEvent[]): Promise<void> {
    this.events.push(...events);
  }
  types(caseId?: string): string[] {
    return this.events.filter((e) => !caseId || e.caseId === caseId).map((e) => e.type);
  }
}

export class InMemoryMediaStore implements MediaStore {
  readonly objects = new Map<string, { data: Uint8Array; mimeType: string }>();
  async save(p: {
    caseId: string;
    kind: string;
    data: Uint8Array;
    mimeType: string;
    at: number;
  }): Promise<string> {
    const key = `media/${p.caseId}/${p.kind.toLowerCase()}-${p.at}-${this.objects.size + 1}`;
    this.objects.set(key, { data: p.data, mimeType: p.mimeType });
    return key;
  }
}

export class StaticConfig implements ConfigSource {
  readonly value: OperationalConfig;
  constructor(input: unknown = {}) {
    this.value = parseConfig(input);
  }
  async get(): Promise<OperationalConfig> {
    return this.value;
  }
}

/** Reloj controlable para el simulador y las evals: "minuto 10" se prueba en milisegundos. */
export class VirtualClock {
  constructor(private t = Date.UTC(2026, 11, 17, 13, 0)) {}
  now = (): number => this.t;
  set(ms: number): void {
    if (ms < this.t) throw new Error("El reloj virtual no retrocede");
    this.t = ms;
  }
  advance(ms: number): number {
    this.t += ms;
    return this.t;
  }
}

export const silentLogger: Logger = { info() {}, warn() {}, error() {} };

export class RecordingLogger implements Logger {
  readonly lines: Array<{ level: string; msg: string; data?: Record<string, unknown> }> = [];
  info(msg: string, data?: Record<string, unknown>) {
    this.lines.push({ level: "info", msg, ...(data ? { data } : {}) });
  }
  warn(msg: string, data?: Record<string, unknown>) {
    this.lines.push({ level: "warn", msg, ...(data ? { data } : {}) });
  }
  error(msg: string, data?: Record<string, unknown>) {
    this.lines.push({ level: "error", msg, ...(data ? { data } : {}) });
  }
}
