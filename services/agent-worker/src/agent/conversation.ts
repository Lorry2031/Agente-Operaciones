import type Anthropic from "@anthropic-ai/sdk";
import type { MessagingChannel } from "@lorry/channels";
import { normalizePhone, type InboundMessage } from "@lorry/domain";
import type { CaseEngine, CaseRecord, Logger, MediaStore } from "@lorry/engine";
import type { DirectoryProvider } from "@lorry/providers";
import { SYSTEM_PROMPT, SYSTEM_PROMPT_VERSION } from "../../prompts/system.v1.js";
import type { LlmClient } from "./llm.js";
import { TOOL_DEFINITIONS, runTool, snapshot } from "./tools.js";

/** Turnos de texto plano de la conversación (las imágenes no se guardan en el historial del modelo). */
export interface ConversationTurn {
  role: "user" | "assistant";
  text: string;
  at: number;
}

export interface ConversationStore {
  /** Turnos del caso (no del teléfono: un caso nuevo no hereda la conversación anterior). */
  recent(caseId: string, limit: number): Promise<ConversationTurn[]>;
  append(caseId: string, turn: ConversationTurn): Promise<void>;
}

/** Audio → texto (Amazon Transcribe en AWS). */
export interface Transcriber {
  transcribe(audio: { data: Uint8Array; mimeType: string }): Promise<string | null>;
}

export interface AgentDeps {
  llm: LlmClient;
  engine: CaseEngine;
  directory: DirectoryProvider;
  channel: MessagingChannel;
  media: MediaStore;
  transcriber: Transcriber;
  store: ConversationStore;
  now: () => number;
  logger: Logger;
  model: string;
  effort?: "low" | "medium" | "high";
  maxToolIterations?: number;
  historyTurns?: number;
}

export interface AgentTurnResult {
  caseId: string;
  reply: string | null;
  toolsUsed: string[];
  promptVersion: string;
}

const FALLBACK_REPLY =
  "Disculpa, tuve un inconveniente. Ya le aviso a un coordinador de Lorry para que te ayude de inmediato.";

/**
 * Conversación con el conductor: prepara el turno (audio, foto, ubicación), corre el ciclo de
 * herramientas con Claude y envía la respuesta. Las decisiones las toma el motor a través de las tools.
 */
export class ConversationAgent {
  constructor(private readonly d: AgentDeps) {}

  async handle(msg: InboundMessage): Promise<AgentTurnResult> {
    const phone = normalizePhone(msg.from) ?? msg.from;
    const { record, created } = await this.d.engine.openCase(phone);
    const caseId = record.caseId;
    if (created) await this.identifyDriver(caseId, phone, msg.profileName);

    const { text, image } = await this.prepare(caseId, msg);
    await this.d.engine.handle(caseId, {
      type: "CONVERSATION_PROGRESS",
      ...(record.workflow.status === "NUEVO" ? { status: "IDENTIFICANDO" as const } : {}),
    });

    const history = await this.d.store.recent(caseId, this.d.historyTurns ?? 20);
    const current = await this.d.engine.get(caseId);
    const messages: Anthropic.MessageParam[] = history.map((t) => ({ role: t.role, content: t.text }));
    const userContent: Anthropic.ContentBlockParam[] = [
      { type: "text", text: `<estado_caso>${JSON.stringify(snapshot(current))}</estado_caso>\n${text}` },
    ];
    if (image) {
      userContent.push({
        type: "image",
        source: { type: "base64", media_type: image.mimeType, data: image.base64 },
      });
    }
    messages.push({ role: "user", content: userContent });
    await this.d.store.append(caseId, { role: "user", text, at: msg.timestamp });

    const toolsUsed: string[] = [];
    let reply: string | null;
    try {
      reply = await this.loop(caseId, messages, toolsUsed);
    } catch (err) {
      this.d.logger.error("falló la conversación con el modelo", { caseId, error: String(err) });
      reply = FALLBACK_REPLY;
      await this.d.engine.handle(caseId, {
        type: "OPEN_ESCALATION",
        kind: "TRANSFER",
        reason: "OTHER",
        detail: "Falla del agente",
      });
    }

    if (reply) {
      const rec = await this.d.engine.get(caseId);
      await this.d.engine.sendMessage(rec, phone, { type: "text", text: reply });
      await this.d.store.append(caseId, { role: "assistant", text: reply, at: this.d.now() });
    }
    this.d.logger.info("turno del agente", {
      caseId,
      tools: toolsUsed,
      promptVersion: SYSTEM_PROMPT_VERSION,
    });
    return { caseId, reply, toolsUsed, promptVersion: SYSTEM_PROMPT_VERSION };
  }

  private async loop(
    caseId: string,
    messages: Anthropic.MessageParam[],
    toolsUsed: string[],
  ): Promise<string | null> {
    const max = this.d.maxToolIterations ?? 8;
    for (let i = 0; i < max; i++) {
      const response = await this.d.llm.createMessage({
        model: this.d.model,
        max_tokens: 1024,
        // El prompt y las tools no cambian entre turnos: se cachean.
        system: [{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
        tools: TOOL_DEFINITIONS,
        messages,
        output_config: { effort: this.d.effort ?? "low" },
      });
      if (response.stop_reason === "refusal") throw new Error("el modelo se negó a responder");
      messages.push({ role: "assistant", content: response.content });

      if (response.stop_reason === "pause_turn") continue;
      const uses = response.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
      if (uses.length === 0) {
        const text = response.content
          .filter((b): b is Anthropic.TextBlock => b.type === "text")
          .map((b) => b.text)
          .join("\n")
          .trim();
        return text || null;
      }
      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const use of uses) {
        toolsUsed.push(use.name);
        let output: Record<string, unknown>;
        try {
          output = await runTool(use.name, use.input as Record<string, unknown>, {
            caseId,
            engine: this.d.engine,
            directory: this.d.directory,
            now: this.d.now,
          });
        } catch (err) {
          this.d.logger.error("falló una herramienta", { caseId, tool: use.name, error: String(err) });
          output = { ok: false, error: "ERROR_INTERNO" };
        }
        results.push({ type: "tool_result", tool_use_id: use.id, content: JSON.stringify(output) });
      }
      messages.push({ role: "user", content: results });
    }
    this.d.logger.warn("se agotaron las iteraciones de herramientas", { caseId });
    return null;
  }

  private async identifyDriver(caseId: string, phone: string, profileName?: string): Promise<void> {
    const contact = await this.d.directory.identifyContact(phone);
    const driver =
      contact.role === "DRIVER" && contact.refId ? await this.d.directory.getDriver(contact.refId) : null;
    await this.d.engine.updateFacts(caseId, (f) => {
      if (driver) {
        f.driverId = driver.driverId;
        f.driverName = driver.name;
      } else if (profileName) {
        f.driverName = profileName;
      }
    });
  }

  /** Convierte el mensaje en texto para el modelo y guarda lo que haya que guardar. */
  private async prepare(
    caseId: string,
    msg: InboundMessage,
  ): Promise<{
    text: string;
    image?: { base64: string; mimeType: "image/jpeg" | "image/png" | "image/webp" | "image/gif" };
  }> {
    const c = msg.content;
    const now = this.d.now();
    switch (c.type) {
      case "text":
        return { text: c.text };
      case "interactive":
        return { text: c.title ?? c.replyId };
      case "location": {
        await this.d.engine.updateFacts(caseId, (f) => {
          f.location = {
            lat: c.lat,
            lng: c.lng,
            ...(c.address ? { address: c.address } : c.name ? { address: c.name } : {}),
            ...(f.location?.reference ? { reference: f.location.reference } : {}),
          };
        });
        return { text: `[ubicación compartida${c.address ? `: ${c.address}` : ""}]` };
      }
      case "audio": {
        const audio = await this.d.channel.downloadMedia(c.mediaId);
        const transcript = await this.d.transcriber.transcribe(audio);
        return { text: transcript ? `[audio] ${transcript}` : "[audio que no se pudo transcribir]" };
      }
      case "image": {
        const media = await this.d.channel.downloadMedia(c.mediaId);
        const key = await this.d.media.save({
          caseId,
          kind: "DRIVER",
          data: media.data,
          mimeType: media.mimeType,
          at: now,
        });
        await this.d.engine.updateFacts(caseId, (f) =>
          f.photos.push({ kind: "OTHER", key, at: now, from: "DRIVER" }),
        );
        const text = `[foto key=${key}]${c.caption ? ` ${c.caption}` : ""}`;
        const mime = media.mimeType.split(";")[0]!.trim();
        if (mime === "image/jpeg" || mime === "image/png" || mime === "image/webp" || mime === "image/gif") {
          return { text, image: { base64: Buffer.from(media.data).toString("base64"), mimeType: mime } };
        }
        return { text: `${text} (formato no visible)` };
      }
      case "unsupported":
        return { text: `[mensaje de tipo ${c.rawType} que no puedo ver]` };
    }
  }
}

export class InMemoryConversationStore implements ConversationStore {
  private readonly turns = new Map<string, ConversationTurn[]>();
  async recent(caseId: string, limit: number): Promise<ConversationTurn[]> {
    return (this.turns.get(caseId) ?? []).slice(-limit);
  }
  async append(caseId: string, turn: ConversationTurn): Promise<void> {
    const list = this.turns.get(caseId) ?? [];
    list.push(turn);
    this.turns.set(caseId, list);
  }
}

export class NoTranscriber implements Transcriber {
  async transcribe(): Promise<string | null> {
    return null;
  }
}

export type { CaseRecord };
