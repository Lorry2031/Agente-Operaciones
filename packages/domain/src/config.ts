import { z } from "zod";

/**
 * Configuración operativa (tabla Config). Todos los tiempos son parámetros, nunca constantes en código
 * (sección 3.5). Las unidades van en el nombre para evitar ambigüedades: *Seconds, *Cop.
 *
 * Los valores por defecto reflejan el documento de requisitos; los marcados como PENDIENTE están
 * abiertos en la sección 10 y se deben confirmar con operaciones.
 */
export const OperationalConfigSchema = z.object({
  /** Modo copiloto: todo despacho requiere aprobación del coordinador (fase 1). */
  copilotMode: z.boolean().default(true),

  approvalCap: z
    .object({
      /** Tope de autonomía en COP (sección 3.3). */
      amountCop: z.number().int().positive().default(200_000),
      /** PENDIENTE (sección 10): si la tarifa comparada incluye IVA. */
      tariffIncludesVat: z.boolean().default(true),
      /** PENDIENTE (sección 10): si la tarifa comparada incluye desplazamiento. */
      tariffIncludesTravel: z.boolean().default(true),
      /** Tasa de IVA para normalizar tarifas que vengan sin IVA. */
      vatRate: z.number().min(0).max(1).default(0.19),
    })
    .prefault({}),

  workshopSearch: z
    .object({
      /** Espera de respuesta de carros talleres antes de insistir (minuto 5). */
      responseWindowSeconds: z.number().int().positive().default(300),
      /** Límite absoluto desde el primer mensaje para pasar a aliados (minuto 10). */
      allyFallbackAfterSeconds: z.number().int().positive().default(600),
      /** Ventana para recoger más confirmaciones tras la primera y elegir la más cercana. PENDIENTE (pregunta 6). */
      multiConfirmWindowSeconds: z.number().int().nonnegative().default(90),
      /** Llamadas de insistencia por carro taller (fase 3; en el MVP la voz es un stub). */
      maxCallAttempts: z.number().int().nonnegative().default(3),
    })
    .prefault({}),

  allySearch: z
    .object({
      /** Tiempo máximo para que un aliado confirme. PENDIENTE (sección 10, propuesto 10 min). */
      confirmTimeoutSeconds: z.number().int().positive().default(600),
      /** Rechazos o silencios antes de escalar al coordinador. */
      maxAttemptsBeforeEscalation: z.number().int().positive().default(2),
      /** Candidatos que se pre-filtran por distancia antes de pedir ETA (control de costo). */
      etaCandidates: z.number().int().positive().default(8),
    })
    .prefault({}),

  followUp: z
    .object({
      /** Retraso tolerado sobre la hora estimada antes de consultar al recurso (sección 3.6). */
      lateArrivalGraceSeconds: z.number().int().positive().default(900),
      /** Espera de la confirmación final del conductor antes de recordar. */
      closeConfirmationReminderSeconds: z.number().int().positive().default(1800),
    })
    .prefault({}),

  escalation: z
    .object({
      /** Espera de respuesta de un coordinador antes de llamarlo / pasar al siguiente (sección 3.7). */
      coordinatorResponseSeconds: z.number().int().positive().default(300),
      /** Intervalo máximo sin enviar nada al conductor mientras el caso espera. */
      driverUpdateIntervalSeconds: z.number().int().positive().default(300),
    })
    .prefault({}),

  monitoring: z
    .object({
      /** Alarma si un caso no terminal pasa este tiempo sin cambiar de estado ("X" del criterio 9). */
      stuckCaseAfterSeconds: z.number().int().positive().default(1200),
    })
    .prefault({}),
});

export type OperationalConfig = z.infer<typeof OperationalConfigSchema>;

/** Configuración con todos los valores por defecto. */
export function defaultConfig(): OperationalConfig {
  return OperationalConfigSchema.parse({});
}

/** Valida y completa una configuración parcial (por ejemplo, la leída de DynamoDB). */
export function parseConfig(input: unknown): OperationalConfig {
  return OperationalConfigSchema.parse(input ?? {});
}
