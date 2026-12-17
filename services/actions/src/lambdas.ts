import { SendTaskSuccessCommand, SFNClient } from "@aws-sdk/client-sfn";
import { createAwsSystem, powertoolsLogger, readEnv } from "@lorry/aws";
import {
  decideStep,
  registerWaitStep,
  stuckReport,
  type CycleInput,
  type DecideOutput,
  type RegisterWaitInput,
} from "./cycle.js";

/*
 * Lambdas del ciclo de cada caso (ADR-0011). El sistema se arma una vez por contenedor y se
 * reutiliza entre invocaciones.
 */
const logger = powertoolsLogger("actions");
let system: ReturnType<typeof createAwsSystem> | undefined;
const sys = () => (system ??= createAwsSystem(readEnv(), logger));
const sfn = new SFNClient({});

export async function decide(input: CycleInput): Promise<DecideOutput> {
  const out = await decideStep(sys(), input, Date.now);
  logger.info("caso evaluado", { ...out });
  return out;
}

export async function registerWait(input: RegisterWaitInput): Promise<{ outcome: string }> {
  const outcome = await registerWaitStep(
    {
      repo: sys().repo,
      release: async (token, caseId) => {
        await sfn.send(new SendTaskSuccessCommand({ taskToken: token, output: JSON.stringify({ caseId }) }));
      },
      now: Date.now,
    },
    input,
  );
  logger.info("espera del caso", { caseId: input.caseId, waitSeconds: input.waitSeconds, outcome });
  return { outcome };
}

/**
 * Cada 5 minutos: métricas en formato EMF (CloudWatch las extrae del log sin llamadas extra).
 * La alarma de OverdueTimers avisa si el ciclo de algún caso dejó de correr.
 */
export async function stuckMonitor(): Promise<void> {
  const now = Date.now();
  const report = stuckReport(await sys().repo.listOpen(), now);
  // EMF se lee de stdout; una línea JSON por métrica.
  process.stdout.write(
    `${JSON.stringify({
      _aws: {
        Timestamp: now,
        CloudWatchMetrics: [
          {
            Namespace: "Lorry/Operaciones",
            Dimensions: [["Stage"]],
            Metrics: [
              { Name: "OpenCases", Unit: "Count" },
              { Name: "OverdueTimers", Unit: "Count" },
              { Name: "StaleCases", Unit: "Count" },
            ],
          },
        ],
      },
      Stage: process.env.STAGE ?? "dev",
      OpenCases: report.open,
      OverdueTimers: report.overdue.length,
      StaleCases: report.stale.length,
    })}\n`,
  );
  if (report.overdue.length > 0) logger.error("casos con el ciclo detenido", { caseIds: report.overdue });
  if (report.stale.length > 0) logger.warn("casos abiertos sin actividad", { caseIds: report.stale });
}
