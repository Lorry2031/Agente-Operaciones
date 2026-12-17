import { createHash } from "node:crypto";

/**
 * Normaliza un teléfono a E.164 sin "+" (formato que usa WhatsApp Cloud API en `wa_id`).
 * Asume Colombia (+57) cuando llega un celular local de 10 dígitos que empieza por 3.
 * Devuelve null si el resultado no parece un número válido.
 */
export function normalizePhone(raw: string, defaultCountryCode = "57"): string | null {
  const digits = raw.replace(/\D/g, "");
  if (digits.length === 0) return null;
  let normalized = digits.replace(/^00/, "");
  if (normalized.length === 10 && normalized.startsWith("3")) normalized = defaultCountryCode + normalized;
  if (normalized.length < 10 || normalized.length > 15) return null;
  return normalized;
}

/**
 * Normaliza una placa colombiana: mayúsculas, sin espacios ni guiones.
 * Vehículos: AAA123. Motos: AAA12A. Remolques: R12345 / S12345.
 * Diplomáticas u otras se aceptan si son alfanuméricas de 5 a 7 caracteres; la validación de que
 * pertenece a la flota la hace el directorio, no esta función.
 */
export function normalizePlate(raw: string): string | null {
  const plate = raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!/^[A-Z0-9]{5,7}$/.test(plate)) return null;
  return plate;
}

/** Patrón estándar de placa de vehículo de carga/pasajeros en Colombia (AAA123). */
export function isStandardPlate(plate: string): boolean {
  return /^[A-Z]{3}\d{3}$/.test(plate);
}

/**
 * Seudonimiza un teléfono para logs (Ley 1581: minimizar datos personales).
 * Conserva los últimos 4 dígitos para soporte y un hash corto estable para correlacionar.
 */
export function redactPhone(phone: string, salt = process.env.LOG_HASH_SALT ?? ""): string {
  const hash = createHash("sha256")
    .update(salt + phone)
    .digest("hex")
    .slice(0, 10);
  return `ph_${hash}_${phone.slice(-4)}`;
}
