import { describe, expect, it, vi } from "vitest";
import {
  GuardedMessagingChannel,
  InMemoryMessagingChannel,
  NoopVoiceChannel,
  parseOutboundMode,
} from "../src/index.js";

const msg = { type: "text", text: "hola" } as const;

describe("GuardedMessagingChannel", () => {
  it("en allowlist solo deja pasar números permitidos", async () => {
    const inner = new InMemoryMessagingChannel();
    const onBlocked = vi.fn();
    const ch = new GuardedMessagingChannel(inner, {
      mode: "allowlist",
      allowlist: ["15550001111"],
      onBlocked,
    });
    expect((await ch.send("15550001111", msg)).status).toBe("sent");
    expect(await ch.send("573001112233", msg)).toEqual({
      status: "blocked",
      reason: "destinatario fuera de la lista permitida",
    });
    expect(inner.sent).toHaveLength(1);
    expect(onBlocked).toHaveBeenCalledOnce();
  });

  it("dry-run no envía nada", async () => {
    const inner = new InMemoryMessagingChannel();
    const ch = new GuardedMessagingChannel(inner, { mode: "dry-run", allowlist: ["1"] });
    expect((await ch.send("1", msg)).status).toBe("blocked");
    expect(inner.sent).toHaveLength(0);
  });

  it("live envía a cualquiera y delega la descarga de medios", async () => {
    const inner = new InMemoryMessagingChannel();
    inner.registerMedia("M", { data: new Uint8Array([9]), mimeType: "image/png" });
    const ch = new GuardedMessagingChannel(inner, { mode: "live" });
    expect((await ch.send("573001112233", msg)).status).toBe("sent");
    expect((await ch.downloadMedia("M")).mimeType).toBe("image/png");
  });

  it("cualquier modo desconocido se interpreta como dry-run", () => {
    expect(parseOutboundMode("live")).toBe("live");
    expect(parseOutboundMode("allowlist")).toBe("allowlist");
    expect(parseOutboundMode("LIVE")).toBe("dry-run");
    expect(parseOutboundMode(undefined)).toBe("dry-run");
  });
});

describe("InMemoryMessagingChannel", () => {
  it("registra mensajes y filtra por destinatario", async () => {
    const ch = new InMemoryMessagingChannel(() => 42);
    await ch.send("a", msg);
    await ch.send("b", msg);
    expect(ch.sentTo("a")).toEqual([{ to: "a", message: msg, messageId: "wamid.sim.1", at: 42 }]);
    await expect(ch.downloadMedia("nope")).rejects.toThrow();
  });
});

describe("NoopVoiceChannel", () => {
  it("registra la intención de llamar sin llamar", async () => {
    const voice = new NoopVoiceChannel();
    const r = await voice.placeCall({
      to: "573001112233",
      message: "Tienes un servicio pendiente",
      correlationId: "c1",
    });
    expect(r.status).toBe("skipped");
    expect(voice.requested).toHaveLength(1);
    await expect(voice.transfer()).rejects.toThrow();
  });
});
