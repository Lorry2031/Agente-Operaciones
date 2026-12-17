import { CfnOutput, Duration, Stack, type StackProps } from "aws-cdk-lib";
import { HttpApi, HttpMethod, ThrottleSettings } from "aws-cdk-lib/aws-apigatewayv2";
import { HttpLambdaIntegration } from "aws-cdk-lib/aws-apigatewayv2-integrations";
import { PolicyStatement } from "aws-cdk-lib/aws-iam";
import { SqsEventSource } from "aws-cdk-lib/aws-lambda-event-sources";
import { Secret } from "aws-cdk-lib/aws-secretsmanager";
import { Queue, QueueEncryption } from "aws-cdk-lib/aws-sqs";
import { Construct } from "constructs";
import type { StageConfig } from "./config.js";
import { ServiceFunction } from "./constructs/service-function.js";
import type { DataStack } from "./data-stack.js";
import type { WorkflowStack } from "./workflow-stack.js";

/**
 * Entrada de mensajes (ADR-0004): API Gateway HTTP API → Lambda de ingreso → SQS FIFO → agent-worker.
 */
export class MessagingStack extends Stack {
  readonly api: HttpApi;
  readonly ingress: ServiceFunction;
  readonly worker: ServiceFunction;
  readonly inboundQueue: Queue;
  readonly inboundDlq: Queue;

  constructor(
    scope: Construct,
    id: string,
    config: StageConfig,
    data: DataStack,
    workflow: WorkflowStack,
    props?: StackProps,
  ) {
    super(scope, id, props);

    // appSecret se carga a mano desde la consola de Meta; verifyToken se genera aquí.
    const metaSecret = new Secret(this, "MetaWebhookSecret", {
      secretName: `lorry/${config.stage}/meta-webhook`,
      description: "WhatsApp Cloud API: appSecret (cargar manualmente) y verifyToken (generado)",
      generateSecretString: {
        secretStringTemplate: JSON.stringify({ appSecret: "REEMPLAZAR_CON_APP_SECRET_DE_META" }),
        generateStringKey: "verifyToken",
        excludePunctuation: true,
        passwordLength: 40,
      },
    });

    this.inboundDlq = new Queue(this, "InboundDlq", {
      fifo: true,
      retentionPeriod: Duration.days(14),
      encryption: QueueEncryption.SQS_MANAGED,
    });

    // Un turno con Claude puede encadenar varias herramientas y una transcripción (~45 s máx.).
    const workerTimeout = Duration.seconds(120);
    this.inboundQueue = new Queue(this, "InboundQueue", {
      fifo: true,
      contentBasedDeduplication: false,
      // AWS recomienda al menos 6× el timeout de la Lambda consumidora.
      visibilityTimeout: Duration.seconds(workerTimeout.toSeconds() * 6),
      encryption: QueueEncryption.SQS_MANAGED,
      deadLetterQueue: { queue: this.inboundDlq, maxReceiveCount: 5 },
    });

    this.ingress = new ServiceFunction(this, "Ingress", {
      stage: config.stage,
      entryFromRoot: "services/ingress/src/lambda.ts",
      memorySize: 256,
      timeout: Duration.seconds(10),
      environment: {
        META_SECRET_ID: metaSecret.secretArn,
        DEDUP_TABLE: data.dedupTable.tableName,
        RAW_BUCKET: data.mediaBucket.bucketName,
        INBOUND_QUEUE_URL: this.inboundQueue.queueUrl,
      },
    });
    metaSecret.grantRead(this.ingress);
    data.dedupTable.grantReadWriteData(this.ingress);
    data.mediaBucket.grantPut(this.ingress, "raw/*");
    this.inboundQueue.grantSendMessages(this.ingress);

    this.api = new HttpApi(this, "WebhookApi", {
      apiName: `lorry-operaciones-${config.stage}`,
      description: "Webhooks de WhatsApp (y Twilio en la fase 3)",
    });
    const throttle: ThrottleSettings = { rateLimit: 50, burstLimit: 100 };
    this.api.addStage("Throttled", { stageName: "v1", autoDeploy: true, throttle });
    this.api.addRoutes({
      path: "/webhooks/whatsapp",
      methods: [HttpMethod.GET, HttpMethod.POST],
      integration: new HttpLambdaIntegration("IngressIntegration", this.ingress),
    });

    this.worker = new ServiceFunction(this, "AgentWorker", {
      stage: config.stage,
      entryFromRoot: "services/agent-worker/src/lambda.ts",
      timeout: workerTimeout,
      memorySize: 1024,
      environment: {
        ...workflow.systemEnvironment,
        // Fase 1: Claude vía Amazon Bedrock (ADR-0002). El de respaldo se usa si el principal se niega.
        LLM_MODEL_ID: "anthropic.claude-sonnet-5-5",
        LLM_FALLBACK_MODEL_ID: "anthropic.claude-opus-5-5",
      },
    });
    workflow.grantCaseSystem(this.worker);
    // Claude en Bedrock (endpoint Mantle, firma SigV4 con el servicio bedrock-mantle). Acciones exactas
    // por confirmar en la cuenta (docs/pendientes.md): se acotan a la región y a modelos de Anthropic.
    this.worker.addToRolePolicy(
      new PolicyStatement({
        actions: ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
        resources: [
          `arn:aws:bedrock:${this.region}::foundation-model/anthropic.*`,
          `arn:aws:bedrock:${this.region}:${this.account}:inference-profile/*`,
        ],
      }),
    );
    this.worker.addToRolePolicy(new PolicyStatement({ actions: ["bedrock-mantle:*"], resources: ["*"] }));
    // Notas de voz: trabajos de Transcribe por lotes que leen y escriben en media/ del bucket.
    this.worker.addToRolePolicy(
      new PolicyStatement({
        actions: ["transcribe:StartTranscriptionJob", "transcribe:GetTranscriptionJob"],
        resources: ["*"],
      }),
    );
    this.worker.addEventSource(
      new SqsEventSource(this.inboundQueue, { batchSize: 10, reportBatchItemFailures: true }),
    );

    new CfnOutput(this, "WebhookUrl", { value: `${this.api.apiEndpoint}/v1/webhooks/whatsapp` });
    new CfnOutput(this, "MetaSecretName", { value: metaSecret.secretName });
  }
}
