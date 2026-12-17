import { AnthropicBedrockMantle } from "@anthropic-ai/bedrock-sdk";
import type Anthropic from "@anthropic-ai/sdk";

/**
 * Puerto del modelo. En AWS: Claude en Bedrock (ADR-0002). En evals y simulador: ScriptedLlm, que
 * responde de forma determinista para probar el flujo completo sin llamadas reales.
 */
export type LlmRequest = Anthropic.MessageCreateParamsNonStreaming;
export type LlmResponse = Anthropic.Message;

export interface LlmClient {
  createMessage(request: LlmRequest): Promise<LlmResponse>;
}

export interface BedrockLlmOptions {
  region: string;
  /** Si el modelo principal se niega (stop_reason "refusal"), se reintenta una vez con este. */
  fallbackModel?: string;
  client?: Pick<AnthropicBedrockMantle, "messages">;
}

export class BedrockLlm implements LlmClient {
  private readonly client: Pick<AnthropicBedrockMantle, "messages">;

  constructor(private readonly options: BedrockLlmOptions) {
    // Credenciales: rol IAM de la Lambda (cadena por defecto de AWS). Nunca llaves en el código.
    this.client = options.client ?? new AnthropicBedrockMantle({ awsRegion: options.region, apiKey: null });
  }

  async createMessage(request: LlmRequest): Promise<LlmResponse> {
    const response = await this.client.messages.create(request);
    if (
      response.stop_reason === "refusal" &&
      this.options.fallbackModel &&
      this.options.fallbackModel !== request.model
    ) {
      return this.client.messages.create({ ...request, model: this.options.fallbackModel });
    }
    return response;
  }
}

/** Respuestas guionadas para evals: cada llamada recibe la solicitud y devuelve contenido. */
export type ScriptStep = (request: LlmRequest, call: number) => Anthropic.ContentBlock[] | LlmResponse;

export class ScriptedLlm implements LlmClient {
  readonly requests: LlmRequest[] = [];
  private calls = 0;

  constructor(private readonly step: ScriptStep) {}

  async createMessage(request: LlmRequest): Promise<LlmResponse> {
    this.requests.push(structuredClone(request));
    const out = this.step(request, this.calls++);
    if (!Array.isArray(out)) return out;
    return message(out, out.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn", request.model);
  }
}

let toolSeq = 0;

export function message(
  content: Anthropic.ContentBlock[],
  stop: Anthropic.StopReason,
  model = "scripted",
): LlmResponse {
  return {
    id: `msg_${++toolSeq}`,
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason: stop,
    stop_sequence: null,
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
  } as LlmResponse;
}

export const textBlock = (text: string): Anthropic.ContentBlock =>
  ({ type: "text", text, citations: null }) as Anthropic.ContentBlock;

export const toolUse = (name: string, input: Record<string, unknown>): Anthropic.ContentBlock =>
  ({ type: "tool_use", id: `toolu_${++toolSeq}`, name, input }) as Anthropic.ContentBlock;
