import { describe, expect, it } from "vitest";
import { parseWhatsAppWebhook } from "@lorry/channels";
import { loadDirectory } from "../src/directory-loader.js";
import { buildWebhook } from "../src/meta-payload.js";
import { SCENARIOS, runScenario } from "../src/scenarios.js";

const { directory, results } = loadDirectory();

describe("simulador", () => {
  it("carga el directorio de ejemplo sin errores", () => {
    expect(results.flatMap((r) => r.errors)).toEqual([]);
  });

  it("los webhooks simulados los entiende el parser real", () => {
    const body = buildWebhook([
      {
        from: "1",
        id: "a",
        timestamp: 1,
        content: { type: "button", payload: "ORD:1:A" },
        replyTo: "wamid.ORDEN",
      },
      { from: "1", id: "b", timestamp: 1, content: { type: "interactive", id: "APR:1:OK" } },
    ]);
    const { messages } = parseWhatsAppWebhook(JSON.parse(body));
    expect(messages.map((m) => m.content)).toEqual([
      { type: "interactive", replyId: "ORD:1:A", title: "ORD:1:A" },
      { type: "interactive", replyId: "APR:1:OK", title: "APR:1:OK" },
    ]);
    expect(messages[0]!.replyTo).toBe("wamid.ORDEN");
  });

  it.each(Object.keys(SCENARIOS) as Array<keyof typeof SCENARIOS>)("escenario %s pasa", async (name) => {
    const result = await runScenario(name, directory);
    expect(result.log.filter((l) => l.startsWith("✗"))).toEqual([]);
    expect(result.passed).toBe(true);
  });
});
