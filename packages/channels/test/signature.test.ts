import { describe, expect, it } from "vitest";
import { signMetaPayload, verifyMetaSignature } from "../src/index.js";

const SECRET = "app-secret-de-prueba";
const BODY = '{"object":"whatsapp_business_account","entry":[]}';

describe("verifyMetaSignature", () => {
  it("acepta una firma válida", () => {
    expect(verifyMetaSignature(BODY, signMetaPayload(BODY, SECRET), SECRET)).toBe(true);
  });

  it("acepta el cuerpo como bytes", () => {
    expect(verifyMetaSignature(Buffer.from(BODY), signMetaPayload(BODY, SECRET), SECRET)).toBe(true);
  });

  it("rechaza si el cuerpo cambió en un solo carácter", () => {
    expect(verifyMetaSignature(BODY + " ", signMetaPayload(BODY, SECRET), SECRET)).toBe(false);
  });

  it("rechaza otro secreto", () => {
    expect(verifyMetaSignature(BODY, signMetaPayload(BODY, "otro"), SECRET)).toBe(false);
  });

  it.each([undefined, "", "sha1=abc", "sha256=", "sha256=zz", "sha256=" + "a".repeat(63)])(
    "rechaza cabecera malformada %j",
    (header) => expect(verifyMetaSignature(BODY, header, SECRET)).toBe(false),
  );

  it("rechaza si no hay secreto configurado", () => {
    expect(verifyMetaSignature(BODY, signMetaPayload(BODY, ""), "")).toBe(false);
  });
});
