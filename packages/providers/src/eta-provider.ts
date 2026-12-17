import type { GeoPoint } from "@lorry/domain";

/**
 * Tiempo estimado de llegada (ADR-0008). La implementación con API de rutas (Google Routes
 * recomendada) llega en la fase 1; la de distancia en línea recta sirve de pre-filtro de candidatos
 * y de respaldo si la API de rutas falla.
 */
export interface EtaEstimate {
  destinationId: string;
  durationSeconds: number;
  distanceMeters: number;
  source: "routes-api" | "haversine";
}

export interface EtaProvider {
  /** ETA desde cada origen hasta un destino (el vehículo varado). */
  estimate(origins: Array<{ id: string; point: GeoPoint }>, destination: GeoPoint): Promise<EtaEstimate[]>;
}

const EARTH_RADIUS_M = 6_371_000;

export function haversineMeters(a: GeoPoint, b: GeoPoint): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(h));
}

/**
 * Estimación conservadora: distancia en línea recta × factor de tortuosidad / velocidad promedio.
 * Valores por defecto pensados para vías urbanas e intermunicipales de la Costa; configurables.
 */
export class HaversineEtaProvider implements EtaProvider {
  constructor(
    private readonly options: { avgSpeedKmh: number; detourFactor: number } = {
      avgSpeedKmh: 35,
      detourFactor: 1.4,
    },
  ) {}

  async estimate(
    origins: Array<{ id: string; point: GeoPoint }>,
    destination: GeoPoint,
  ): Promise<EtaEstimate[]> {
    const mps = (this.options.avgSpeedKmh * 1000) / 3600;
    return origins.map(({ id, point }) => {
      const distanceMeters = Math.round(haversineMeters(point, destination) * this.options.detourFactor);
      return {
        destinationId: id,
        distanceMeters,
        durationSeconds: Math.round(distanceMeters / mps),
        source: "haversine",
      };
    });
  }
}

/** Los N orígenes más cercanos en línea recta: pre-filtro antes de pagar llamadas a la API de rutas. */
export function nearestByStraightLine<T extends { point: GeoPoint }>(
  origins: T[],
  destination: GeoPoint,
  n: number,
): T[] {
  return origins
    .map((o) => ({ o, d: haversineMeters(o.point, destination) }))
    .sort((x, y) => x.d - y.d)
    .slice(0, n)
    .map((x) => x.o);
}
