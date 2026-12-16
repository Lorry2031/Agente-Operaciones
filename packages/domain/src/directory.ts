import { z } from "zod";

/**
 * Entidades del directorio (clientes, vehículos, conductores, carros talleres, aliados, coordinadores)
 * y del catálogo de servicios. Hoy vienen de CSV exportados de Control Center; en la fase 4 vendrán
 * del MCP de Control Center detrás de la misma interfaz DirectoryProvider.
 */

const phone = z.string().regex(/^\d{10,15}$/, "teléfono en E.164 sin +");
const lat = z.number().min(-90).max(90);
const lng = z.number().min(-180).max(180);

export const GeoPointSchema = z.object({ lat, lng });
export type GeoPoint = z.infer<typeof GeoPointSchema>;

export const ClientSchema = z.object({
  clientId: z.string().min(1),
  name: z.string().min(1),
  contractActive: z.boolean(),
  /** Fecha ISO (YYYY-MM-DD) de fin de contrato, si se conoce. */
  contractEnd: z.string().date().optional(),
});
export type Client = z.infer<typeof ClientSchema>;

/** Medida de llanta por posición. La posición es texto libre normalizado (ej. "E1-IZQ", "E2-DER-EXT"). */
export const TireSlotSchema = z.object({ position: z.string().min(1), size: z.string().min(1) });

export const VehicleSchema = z.object({
  plate: z.string().min(5),
  clientId: z.string().min(1),
  vehicleType: z.string().optional(),
  /** Conductor asignado habitualmente (puede cambiar; el conductor real se confirma en la conversación). */
  driverId: z.string().optional(),
  tires: z.array(TireSlotSchema).default([]),
});
export type Vehicle = z.infer<typeof VehicleSchema>;

export const DriverSchema = z.object({
  driverId: z.string().min(1),
  name: z.string().min(1),
  phone,
  clientId: z.string().min(1),
});
export type Driver = z.infer<typeof DriverSchema>;

export const WorkshopSchema = z.object({
  workshopId: z.string().min(1),
  name: z.string().min(1),
  driverName: z.string().min(1),
  driverPhone: phone,
  active: z.boolean(),
  /** Base habitual; solo como referencia: hoy no hay ubicación en tiempo real (sección 3.5). */
  base: GeoPointSchema.optional(),
});
export type Workshop = z.infer<typeof WorkshopSchema>;

export const AllySchema = z.object({
  allyId: z.string().min(1),
  name: z.string().min(1),
  phone,
  location: GeoPointSchema,
  city: z.string().optional(),
  active: z.boolean(),
  /** PENDIENTE (sección 10): horario de atención en texto, ej. "L-S 06:00-20:00". */
  hours: z.string().optional(),
});
export type Ally = z.infer<typeof AllySchema>;

export const STAFF_ROLES = ["COORDINATOR", "DIRECTOR"] as const;
export const StaffSchema = z.object({
  staffId: z.string().min(1),
  name: z.string().min(1),
  phone,
  role: z.enum(STAFF_ROLES),
  /** Orden de cobertura: 1 = primero en ser contactado. */
  priority: z.number().int().positive(),
  active: z.boolean(),
});
export type Staff = z.infer<typeof StaffSchema>;

export const PROVIDER_TYPES = ["WORKSHOP", "ALLY"] as const;
export const CatalogEntrySchema = z.object({
  serviceCode: z.string().min(1),
  serviceName: z.string().min(1),
  providerType: z.enum(PROVIDER_TYPES),
  /** ID del aliado o del carro taller; "*" aplica a todos los carros talleres. */
  providerId: z.string().min(1),
  tariffCop: z.number().int().nonnegative(),
  includesVat: z.boolean(),
  includesTravel: z.boolean(),
  /** Montar una llanta de inventario: siempre requiere autorización (sección 3.3). */
  isTireChange: z.boolean(),
});
export type CatalogEntry = z.infer<typeof CatalogEntrySchema>;

export const CONTACT_ROLES = ["DRIVER", "WORKSHOP", "ALLY", "COORDINATOR", "DIRECTOR", "UNKNOWN"] as const;
export type ContactRole = (typeof CONTACT_ROLES)[number];

/** Resultado de identificar a quien escribe por su número. */
export interface Contact {
  phone: string;
  role: ContactRole;
  name?: string;
  /** ID de la entidad según el rol (driverId, workshopId, allyId, staffId). */
  refId?: string;
  clientId?: string;
}
