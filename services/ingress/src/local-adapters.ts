import type { InboundMessage } from "@lorry/domain";
import type { DedupStore, EventQueue, Logger, RawEventStore } from "./webhook-handler.js";

/** Adaptadores en memoria: simulador y pruebas, sin AWS. */
export class InMemoryDedupStore implements DedupStore {
  readonly seen = new Set<string>();
  async claim(messageId: string): Promise<boolean> {
    if (this.seen.has(messageId)) return false;
    this.seen.add(messageId);
    return true;
  }
  async release(messageId: string): Promise<void> {
    this.seen.delete(messageId);
  }
}

export class InMemoryRawStore implements RawEventStore {
  readonly objects = new Map<string, string>();
  async put(key: string, body: string): Promise<void> {
    this.objects.set(key, body);
  }
}

export class InMemoryQueue implements EventQueue {
  readonly messages: InboundMessage[] = [];
  async enqueue(message: InboundMessage): Promise<void> {
    this.messages.push(message);
  }
}

export const silentLogger: Logger = { info: () => {}, warn: () => {}, error: () => {} };
