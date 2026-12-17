import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { GetCommand, PutCommand, UpdateCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { InboundMessage } from "@lorry/domain";

/**
 * Tabla Messages: pk = "CONV#<teléfono>", sk = "<epoch ms>#<messageId>".
 * La conversación existe antes que el caso (aún no sabemos la placa), por eso la clave es el teléfono;
 * el caseId se agrega como atributo y se indexa (GSI byCase) cuando el caso exista (fase 1).
 */
export interface MessageStore {
  /** Guarda el mensaje; false si ya estaba (reentrega de SQS). */
  saveInbound(message: InboundMessage): Promise<boolean>;
  /** ¿Ya se procesó (enrutador o agente) sin error? */
  isProcessed?(message: InboundMessage): Promise<boolean>;
  markProcessed?(message: InboundMessage): Promise<void>;
}

export class DynamoMessageStore implements MessageStore {
  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly table: string,
    private readonly retentionDays: number,
  ) {}

  async saveInbound(message: InboundMessage): Promise<boolean> {
    try {
      await this.db.send(
        new PutCommand({
          TableName: this.table,
          Item: {
            pk: `CONV#${message.from}`,
            sk: `${message.timestamp}#${message.messageId}`,
            direction: "IN",
            messageId: message.messageId,
            channel: message.channel,
            content: message.content,
            receivedAt: message.timestamp,
            // Retención (Ley 1581): DynamoDB borra el mensaje al vencer el TTL.
            expiresAt: Math.floor(message.timestamp / 1000) + this.retentionDays * 86400,
          },
          ConditionExpression: "attribute_not_exists(pk)",
        }),
      );
      return true;
    } catch (e) {
      if (e instanceof ConditionalCheckFailedException) return false;
      throw e;
    }
  }

  private key(message: InboundMessage) {
    return { pk: `CONV#${message.from}`, sk: `${message.timestamp}#${message.messageId}` };
  }

  async isProcessed(message: InboundMessage): Promise<boolean> {
    const out = await this.db.send(
      new GetCommand({ TableName: this.table, Key: this.key(message), ConsistentRead: true }),
    );
    return out.Item?.processedAt !== undefined;
  }

  async markProcessed(message: InboundMessage): Promise<void> {
    await this.db.send(
      new UpdateCommand({
        TableName: this.table,
        Key: this.key(message),
        UpdateExpression: "SET processedAt = :t",
        ExpressionAttributeValues: { ":t": Date.now() },
      }),
    );
  }
}
