import type { DownloadedMedia, MessagingChannel, OutboundMessage, SendResult } from "./messaging-channel.js";

export interface SentMessage {
  to: string;
  message: OutboundMessage;
  messageId: string;
  at: number;
}

/**
 * Canal en memoria para pruebas, evals y el simulador: registra lo que el sistema "envía"
 * para que el escenario pueda inspeccionarlo y responder como lo haría cada actor.
 */
export class InMemoryMessagingChannel implements MessagingChannel {
  readonly sent: SentMessage[] = [];
  private readonly media = new Map<string, DownloadedMedia>();
  private counter = 0;

  constructor(private readonly now: () => number = Date.now) {}

  async send(to: string, message: OutboundMessage): Promise<SendResult> {
    const messageId = `wamid.sim.${++this.counter}`;
    this.sent.push({ to, message, messageId, at: this.now() });
    return { status: "sent", messageId };
  }

  async downloadMedia(mediaId: string): Promise<DownloadedMedia> {
    const media = this.media.get(mediaId);
    if (!media) throw new Error(`medio no registrado en el simulador: ${mediaId}`);
    return media;
  }

  registerMedia(mediaId: string, media: DownloadedMedia): void {
    this.media.set(mediaId, media);
  }

  sentTo(to: string): SentMessage[] {
    return this.sent.filter((m) => m.to === to);
  }
}
