import type { Ally, CatalogEntry, Client, Contact, Driver, Staff, Vehicle, Workshop } from "@lorry/domain";
import { pickContact, type DirectoryProvider } from "./directory-provider.js";

export interface DirectorySnapshot {
  clients: Client[];
  vehicles: Vehicle[];
  drivers: Driver[];
  workshops: Workshop[];
  allies: Ally[];
  staff: Staff[];
  catalog: CatalogEntry[];
}

export function emptySnapshot(): DirectorySnapshot {
  return { clients: [], vehicles: [], drivers: [], workshops: [], allies: [], staff: [], catalog: [] };
}

/** Directorio en memoria para pruebas, evals y el simulador. Misma semántica que la versión DynamoDB. */
export class InMemoryDirectory implements DirectoryProvider {
  constructor(private readonly data: DirectorySnapshot) {}

  async identifyContact(phone: string): Promise<Contact> {
    const candidates: Contact[] = [
      ...this.data.staff
        .filter((s) => s.active && s.phone === phone)
        .map((s): Contact => ({ phone, role: s.role, name: s.name, refId: s.staffId })),
      ...this.data.workshops
        .filter((w) => w.driverPhone === phone)
        .map((w): Contact => ({ phone, role: "WORKSHOP", name: w.driverName, refId: w.workshopId })),
      ...this.data.allies
        .filter((a) => a.phone === phone)
        .map((a): Contact => ({ phone, role: "ALLY", name: a.name, refId: a.allyId })),
      ...this.data.drivers
        .filter((d) => d.phone === phone)
        .map((d): Contact => ({
          phone,
          role: "DRIVER",
          name: d.name,
          refId: d.driverId,
          clientId: d.clientId,
        })),
    ];
    return pickContact(phone, candidates);
  }

  async getVehicle(plate: string): Promise<{ vehicle: Vehicle; client: Client } | null> {
    const vehicle = this.data.vehicles.find((v) => v.plate === plate);
    if (!vehicle) return null;
    const client = this.data.clients.find((c) => c.clientId === vehicle.clientId);
    return client ? { vehicle, client } : null;
  }

  async getDriver(driverId: string): Promise<Driver | null> {
    return this.data.drivers.find((d) => d.driverId === driverId) ?? null;
  }

  async listActiveWorkshops(): Promise<Workshop[]> {
    return this.data.workshops.filter((w) => w.active);
  }

  async listActiveAllies(): Promise<Ally[]> {
    return this.data.allies.filter((a) => a.active);
  }

  async listStaff(role?: Staff["role"]): Promise<Staff[]> {
    return this.data.staff
      .filter((s) => s.active && (!role || s.role === role))
      .sort((a, b) => a.priority - b.priority);
  }

  async getCatalogEntries(serviceCode: string): Promise<CatalogEntry[]> {
    return this.data.catalog.filter((c) => c.serviceCode === serviceCode);
  }

  async listServices(): Promise<Array<{ serviceCode: string; serviceName: string }>> {
    const byCode = new Map(this.data.catalog.map((c) => [c.serviceCode, c.serviceName]));
    return [...byCode].map(([serviceCode, serviceName]) => ({ serviceCode, serviceName }));
  }
}
