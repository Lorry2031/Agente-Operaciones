import type { SQSBatchResponse, SQSEvent } from "aws-lambda";
import { createAwsSystem, powertoolsLogger, readEnv } from "@lorry/aws";
import type { InboundMessage } from "@lorry/domain";
import { ConversationAgent } from "./agent/conversation.js";
import { BedrockLlm } from "./agent/llm.js";
import { DynamoMessageStore } from "./message-store.js";
import { processBatch } from "./process-batch.js";

const logger = powertoolsLogger("agent-worker");

function build() {
  const env = readEnv();
  const sys = createAwsSystem(env, logger);
  const model = process.env.LLM_MODEL_ID ?? "anthropic.claude-sonnet-5-5";
  const agent = new ConversationAgent({
    llm: new BedrockLlm({
      region: process.env.AWS_REGION ?? "us-east-1",
      ...(process.env.LLM_FALLBACK_MODEL_ID ? { fallbackModel: process.env.LLM_FALLBACK_MODEL_ID } : {}),
    }),
    engine: sys.engine,
    directory: sys.directory,
    channel: sys.channel,
    media: sys.media,
    transcriber: sys.transcriber,
    store: sys.conversations,
    now: sys.now,
    logger,
    model,
  });
  const store = new DynamoMessageStore(
    sys.db,
    env.MESSAGES_TABLE,
    Number(env.MESSAGE_RETENTION_DAYS ?? "365"),
  );
  /**
   * Primero el enrutador determinista (botones y mensajes de talleres, aliados y coordinadores);
   * solo lo que no maneja —la conversación con el conductor— pasa a Claude.
   */
  const handle = async (msg: InboundMessage) => {
    const routed = await sys.router.route(msg);
    if (!routed.handled) await agent.handle(msg);
  };
  return { store, handle };
}

let deps: ReturnType<typeof build> | undefined;

export async function handler(event: SQSEvent): Promise<SQSBatchResponse> {
  deps ??= build();
  return processBatch(event.Records, { store: deps.store, logger, handle: deps.handle });
}
