import { InMemoryMessagingChannel, NoopVoiceChannel } from "@lorry/channels";
import { HaversineEtaProvider, type DirectoryProvider, type EtaProvider } from "@lorry/providers";
import { CaseEngine } from "./engine.js";
import {
  InMemoryCaseRepository,
  InMemoryContactActivity,
  InMemoryMediaStore,
  InMemoryMetrics,
  InMemoryParticipantIndex,
  LocalWakeScheduler,
  RecordingLogger,
  StaticConfig,
  VirtualClock,
} from "./memory.js";
import { InboundRouter } from "./router.js";

/**
 * Sistema completo en memoria con reloj virtual: el mismo motor y enrutador que en AWS. Lo usan las
 * pruebas, las evals y el simulador. `runUntil` reemplaza a Step Functions disparando los TIMER.
 */
export function createLocalSystem(options: {
  directory: DirectoryProvider;
  config?: unknown;
  clock?: VirtualClock;
  eta?: EtaProvider;
}) {
  const clock = options.clock ?? new VirtualClock();
  const channel = new InMemoryMessagingChannel(clock.now);
  const voice = new NoopVoiceChannel();
  const repo = new InMemoryCaseRepository();
  const activity = new InMemoryContactActivity();
  const participants = new InMemoryParticipantIndex();
  const scheduler = new LocalWakeScheduler();
  const metrics = new InMemoryMetrics();
  const media = new InMemoryMediaStore();
  const logger = new RecordingLogger();
  const config = new StaticConfig(options.config ?? {});
  const eta = options.eta ?? new HaversineEtaProvider();
  const engine = new CaseEngine({
    repo,
    channel,
    voice,
    activity,
    participants,
    scheduler,
    metrics,
    config,
    directory: options.directory,
    eta,
    now: clock.now,
    logger,
  });
  const router = new InboundRouter({
    engine,
    repo,
    participants,
    activity,
    channel,
    media,
    eta,
    now: clock.now,
    logger,
  });

  /** Avanza el reloj hasta `ms` disparando en orden los despertadores vencidos. */
  async function runUntil(ms: number): Promise<void> {
    for (;;) {
      const next = scheduler.next();
      if (next === null || next > ms) break;
      clock.set(Math.max(next, clock.now()));
      for (const { caseId } of scheduler.due(clock.now())) await engine.handle(caseId, { type: "TIMER" });
    }
    clock.set(Math.max(ms, clock.now()));
  }

  return {
    clock,
    channel,
    voice,
    repo,
    activity,
    participants,
    scheduler,
    metrics,
    media,
    logger,
    config,
    engine,
    router,
    runUntil,
  };
}

export type LocalSystem = ReturnType<typeof createLocalSystem>;
