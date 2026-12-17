import type { Ally, CatalogEntry, Client, Contact, Driver, Staff, Vehicle, Workshop } from "@lorry/domain";

/**
 * Fuente del directorio y del catálogo (ADR-0007). Hoy: CSV importados a DynamoDB.
 * Fase 4: MCP de Control Center. El agente y el motor de reglas solo dependen de esta interfaz.
 */
export interface DirectoryProvider {
  /** Identifica a quien escribe por su número. Devuelve rol UNKNOWN si no está registrado. */
  identifyContact(phone: string): Promise<Contact>;
  /** Vehículo y su cliente. null si la placa no pertenece a ninguna flota. */
  getVehicle(plate: string): Promise<{ vehicle: Vehicle; client: Client } | null>;
  getDriver(driverId: string): Promise<Driver | null>;
  listActiveWorkshops(): Promise<Workshop[]>;
  listActiveAllies(): Promise<Ally[]>;
  /** Personal activo ordenado por prioridad de cobertura. */
  listStaff(role?: Staff["role"]): Promise<Staff[]>;
  /** Tarifas de todos los recursos que prestan el servicio. */
  getCatalogEntries(serviceCode: string): Promise<CatalogEntry[]>;
  listServices(): Promise<Array<{ serviceCode: string; serviceName: string }>>;
}

/**
 * Precedencia cuando un número aparece en varios roles: el personal interno primero (un coordinador
 * nunca debe ser tratado como conductor), luego recursos y por último conductores.
 */
export const CONTACT_PRECEDENCE = ["DIRECTOR", "COORDINATOR", "WORKSHOP", "ALLY", "DRIVER"] as const;

export function pickContact(phone: string, candidates: Contact[]): Contact {
  for (const role of CONTACT_PRECEDENCE) {
    const found = candidates.find((c) => c.role === role);
    if (found) return found;
  }
  return { phone, role: "UNKNOWN" };
}
