import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Verifica la cabecera X-Hub-Signature-256 de Meta: "sha256=" + HMAC-SHA256(app_secret, cuerpo crudo).
 * Debe calcularse sobre los bytes exactos recibidos, antes de cualquier JSON.parse.
 */
export function verifyMetaSignature(
  rawBody: string | Uint8Array,
  signatureHeader: string | undefined,
  appSecret: string,
): boolean {
  if (!signatureHeader || !appSecret) return false;
  const [scheme, received] = signatureHeader.split("=", 2);
  if (scheme !== "sha256" || !received || !/^[0-9a-f]{64}$/i.test(received)) return false;
  const expected = createHmac("sha256", appSecret).update(rawBody).digest();
  const given = Buffer.from(received, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Firma un cuerpo como lo haría Meta. Solo para pruebas y el simulador. */
export function signMetaPayload(rawBody: string, appSecret: string): string {
  return "sha256=" + createHmac("sha256", appSecret).update(rawBody).digest("hex");
}
