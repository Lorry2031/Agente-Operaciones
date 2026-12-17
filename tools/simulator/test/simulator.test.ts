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

describe("sesión con motor (pnpm sim repl)", () => {
  it("despacha con datos de demostración, enruta botones y muestra los salientes", async () => {
    const { EngineSession } = await import("../src/engine-session.js");
    const { loadDirectory } = await import("../src/directory-loader.js");
    const s = new EngineSession(loadDirectory().directory, { start: Date.UTC(2026, 11, 17, 13) });
    const sim = (from: string, content: import("../src/meta-payload.js").SimContent, id: string) =>
      s.pipeline.deliver([{ from, id, timestamp: Math.floor(s.now() / 1000), content }]);

    await sim("15550100001", { type: "text", text: "hola" }, "wamid.a");
    expect(s.unattended).toHaveLength(1);
    expect(await s.fillDemoFacts("15550100001")).toBe("C-1001");
    expect(await s.dispatch("15550100001")).toEqual({ outcome: "DISPATCHED" });
    expect(s.newOutbound().filter((l) => l.includes("lorry_disponibilidad_carro_taller"))).toHaveLength(2);

    await sim("15550100101", { type: "button", payload: "WS:1001:Y" }, "wamid.b");
    await sim("15550100101", { type: "location", lat: 10.99, lng: -74.79 }, "wamid.c");
    await sim("15550100102", { type: "button", payload: "WS:1001:N" }, "wamid.d");
    expect((await s.status("15550100001"))[0]).toContain("EN_CAMINO");
    expect(s.newOutbound().some((l) => l.startsWith("→ 15550100001"))).toBe(true);
    await s.advance(60);
    expect(await s.dispatch("15559999999")).toBeNull();
  });
});
