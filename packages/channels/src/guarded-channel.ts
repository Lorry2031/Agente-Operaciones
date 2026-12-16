import type { DownloadedMedia, MessagingChannel, OutboundMessage, SendResult } from "./messaging-channel.js";

/**
 * Guardián de destinatarios. Regla del proyecto: no se envían mensajes a números reales sin
 * confirmación. Fuera de producción solo pasan los números de la lista permitida (números de prueba
 * de Meta o del equipo); el resto se bloquea y se registra.
 *
 * - "live": sin restricción (solo producción, con aprobación explícita).
 * - "allowlist": solo números listados.
 * - "dry-run": no envía nada; útil para validar flujos en staging con datos reales.
 */
export type OutboundMode = "live" | "allowlist" | "dry-run";

export interface GuardOptions {
  mode: OutboundMode;
  allowlist?: Iterable<string>;
  onBlocked?: (to: string, message: OutboundMessage, reason: string) => void;
}

export class GuardedMessagingChannel implements MessagingChannel {
  private readonly allowlist: ReadonlySet<string>;

  constructor(
    private readonly inner: MessagingChannel,
    private readonly options: GuardOptions,
  ) {
    this.allowlist = new Set(options.allowlist ?? []);
  }

  async send(to: string, message: OutboundMessage): Promise<SendResult> {
    const reason = this.blockReason(to);
    if (reason) {
      this.options.onBlocked?.(to, message, reason);
      return { status: "blocked", reason };
    }
    return this.inner.send(to, message);
  }

  downloadMedia(mediaId: string): Promise<DownloadedMedia> {
    return this.inner.downloadMedia(mediaId);
  }

  private blockReason(to: string): string | null {
    switch (this.options.mode) {
      case "live":
        return null;
      case "dry-run":
        return "modo dry-run: no se envían mensajes";
      case "allowlist":
        return this.allowlist.has(to) ? null : "destinatario fuera de la lista permitida";
    }
  }
}

/** Interpreta la configuración de entorno. Por seguridad, cualquier valor desconocido es dry-run. */
export function parseOutboundMode(raw: string | undefined): OutboundMode {
  return raw === "live" || raw === "allowlist" ? raw : "dry-run";
}
