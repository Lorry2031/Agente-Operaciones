import { describe, expect, it } from "vitest";
import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { readStageConfig } from "../lib/config.js";
import { DataStack } from "../lib/data-stack.js";
import { MessagingStack } from "../lib/messaging-stack.js";
import { ObservabilityStack } from "../lib/observability-stack.js";
import { WorkflowStack } from "../lib/workflow-stack.js";

function synth(context: Record<string, unknown> = {}) {
  // Sin empaquetado de Lambdas en pruebas (se valida aparte con `cdk synth`).
  const app = new App({ context: { "aws:cdk:bundling-stacks": [], stage: "staging", ...context } });
  const config = readStageConfig(app.node);
  const env = { account: "111111111111", region: config.region };
  const data = new DataStack(app, "Data", config, { env });
  const workflow = new WorkflowStack(app, "Workflow", config, data, { env });
  const messaging = new MessagingStack(app, "Messaging", config, data, workflow, { env });
  const obs = new ObservabilityStack(app, "Obs", config, messaging, workflow, { env });
  return {
    data: Template.fromStack(data),
    workflow: Template.fromStack(workflow),
    messaging: Template.fromStack(messaging),
    obs: Template.fromStack(obs),
    config,
  };
}

const t = synth();

describe("DataStack", () => {
  it("crea las 6 tablas on-demand y cifradas", () => {
    t.data.resourceCountIs("AWS::DynamoDB::Table", 6);
    t.data.allResourcesProperties("AWS::DynamoDB::Table", {
      BillingMode: "PAY_PER_REQUEST",
      SSESpecification: { SSEEnabled: true },
    });
  });

  it("indexa el directorio por teléfono y por tipo", () => {
    t.data.hasResourceProperties("AWS::DynamoDB::Table", {
      GlobalSecondaryIndexes: Match.arrayWith([
        Match.objectLike({ IndexName: "byPhone" }),
        Match.objectLike({ IndexName: "byType" }),
      ]),
      KeySchema: [
        { AttributeName: "pk", KeyType: "HASH" },
        { AttributeName: "sk", KeyType: "RANGE" },
      ],
    });
  });

  it("la tabla de deduplicación expira por TTL", () => {
    t.data.hasResourceProperties("AWS::DynamoDB::Table", {
      TimeToLiveSpecification: { AttributeName: "expiresAt", Enabled: true },
      KeySchema: [{ AttributeName: "pk", KeyType: "HASH" }],
    });
  });

  it("los buckets bloquean acceso público y exigen TLS; los crudos expiran", () => {
    t.data.allResourcesProperties("AWS::S3::Bucket", {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
    });
    t.data.hasResourceProperties("AWS::S3::Bucket", {
      LifecycleConfiguration: {
        Rules: Match.arrayWith([Match.objectLike({ Prefix: "raw/", ExpirationInDays: 400 })]),
      },
    });
    t.data.hasResourceProperties("AWS::S3::BucketPolicy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({ Effect: "Deny", Condition: { Bool: { "aws:SecureTransport": "false" } } }),
        ]),
      },
    });
  });

  it("dispara el importador solo para CSV bajo imports/", () => {
    t.data.hasResourceProperties("Custom::S3BucketNotifications", {
      NotificationConfiguration: {
        LambdaFunctionConfigurations: [
          Match.objectLike({
            Filter: {
              Key: {
                FilterRules: Match.arrayWith([
                  { Name: "suffix", Value: ".csv" },
                  { Name: "prefix", Value: "imports/" },
                ]),
              },
            },
          }),
        ],
      },
    });
  });

  it("staging destruye datos al borrar el stack; prod los conserva", () => {
    t.data.hasResource("AWS::DynamoDB::Table", { DeletionPolicy: "Delete" });
    const prod = synth({ stage: "prod" });
    prod.data.allResources("AWS::DynamoDB::Table", { DeletionPolicy: Match.anyValue() });
    expect(
      Object.values(prod.data.findResources("AWS::DynamoDB::Table", { DeletionPolicy: "Retain" })).length,
    ).toBe(5);
  });
});

describe("MessagingStack", () => {
  it("usa SQS FIFO con DLQ y deduplicación explícita", () => {
    t.messaging.hasResourceProperties("AWS::SQS::Queue", {
      FifoQueue: true,
      ContentBasedDeduplication: false,
      VisibilityTimeout: 720,
      RedrivePolicy: Match.objectLike({ maxReceiveCount: 5 }),
    });
    t.messaging.resourceCountIs("AWS::SQS::Queue", 2);
  });

  it("expone GET y POST del webhook en un HTTP API con throttling", () => {
    t.messaging.hasResourceProperties("AWS::ApiGatewayV2::Route", { RouteKey: "GET /webhooks/whatsapp" });
    t.messaging.hasResourceProperties("AWS::ApiGatewayV2::Route", { RouteKey: "POST /webhooks/whatsapp" });
    t.messaging.hasResourceProperties("AWS::ApiGatewayV2::Stage", {
      StageName: "v1",
      DefaultRouteSettings: { ThrottlingRateLimit: 50, ThrottlingBurstLimit: 100 },
    });
  });

  it("Lambdas en Node 22 ARM64 con X-Ray; el worker lee la cola con fallos parciales", () => {
    t.messaging.allResourcesProperties("AWS::Lambda::Function", {
      Runtime: "nodejs22.x",
      Architectures: ["arm64"],
      TracingConfig: { Mode: "Active" },
    });
    t.messaging.hasResourceProperties("AWS::Lambda::EventSourceMapping", {
      BatchSize: 10,
      FunctionResponseTypes: ["ReportBatchItemFailures"],
    });
  });

  it("el secreto de Meta se genera sin valores reales en el código", () => {
    t.messaging.hasResourceProperties("AWS::SecretsManager::Secret", {
      Name: "lorry/staging/meta-webhook",
      GenerateSecretString: Match.objectLike({ GenerateStringKey: "verifyToken" }),
    });
  });

  it("el worker puede invocar Claude en Bedrock y Transcribe", () => {
    t.messaging.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({ Action: ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"] }),
          Match.objectLike({
            Action: ["transcribe:StartTranscriptionJob", "transcribe:GetTranscriptionJob"],
          }),
        ]),
      },
    });
  });

  it("el worker arranca en dry-run y apunta a Claude en Bedrock", () => {
    t.messaging.hasResourceProperties("AWS::Lambda::Function", {
      Environment: {
        Variables: Match.objectLike({
          OUTBOUND_MODE: "dry-run",
          LLM_MODEL_ID: "anthropic.claude-sonnet-5-5",
          CASES_TABLE: Match.anyValue(),
          STATE_MACHINE_ARN: Match.anyValue(),
        }),
      },
    });
  });
});

describe("WorkflowStack", () => {
  it("una máquina por caso: Decidir ↔ Esperar con task token y timeout dinámico", () => {
    t.workflow.hasResourceProperties("AWS::StepFunctions::StateMachine", {
      StateMachineName: "lorry-casos-staging",
      TracingConfiguration: { Enabled: true },
    });
    const sm = Object.values(t.workflow.findResources("AWS::StepFunctions::StateMachine"))[0]!;
    const body = JSON.stringify(sm.Properties.DefinitionString);
    expect(body).toContain("waitForTaskToken");
    expect(body).toContain("TimeoutSecondsPath");
    expect(body).toContain("States.Timeout");
  });

  it("el secreto de WhatsApp solo tiene marcadores, nunca un token", () => {
    const secret = Object.values(t.workflow.findResources("AWS::SecretsManager::Secret"))[0]!;
    expect(secret.Properties.Name).toBe("lorry/staging/whatsapp-api");
    expect(JSON.stringify(secret.Properties.SecretString)).toContain("REEMPLAZAR_CON_TOKEN_DE_SISTEMA");
  });

  it("eventos del caso → Firehose → data lake comprimido por fecha", () => {
    t.workflow.hasResourceProperties("AWS::Events::Rule", {
      EventPattern: { source: ["lorry.operaciones"] },
    });
    t.workflow.hasResourceProperties("AWS::KinesisFirehose::DeliveryStream", {
      ExtendedS3DestinationConfiguration: Match.objectLike({
        CompressionFormat: "GZIP",
        Prefix: Match.stringLikeRegexp("^events/year="),
      }),
    });
  });

  it("el monitor de casos atascados corre cada 5 minutos", () => {
    t.workflow.hasResourceProperties("AWS::Events::Rule", { ScheduleExpression: "rate(5 minutes)" });
  });

  it("las Lambdas del ciclo arrancan en dry-run", () => {
    t.workflow.hasResourceProperties("AWS::Lambda::Function", {
      Handler: "index.decide",
      Environment: { Variables: Match.objectLike({ OUTBOUND_MODE: "dry-run", OUTBOUND_ALLOWLIST: "" }) },
    });
  });
});

describe("ObservabilityStack", () => {
  it("crea alarmas de errores, 5xx, DLQ, cola, casos atascados y ciclo fallido", () => {
    t.obs.resourceCountIs("AWS::CloudWatch::Alarm", 8);
    t.obs.hasResourceProperties("AWS::CloudWatch::Alarm", {
      MetricName: "OverdueTimers",
      Namespace: "Lorry/Operaciones",
      EvaluationPeriods: 2,
    });
    t.obs.hasResourceProperties("AWS::CloudWatch::Alarm", {
      MetricName: "ApproximateAgeOfOldestMessage",
      Threshold: 60,
    });
  });
});

describe("readStageConfig", () => {
  it("impide envío real fuera de producción", () => {
    expect(() => synth({ outboundMode: "live" })).toThrow(/solo se permite en prod/);
    expect(() => synth({ stage: "prod", outboundMode: "live" })).not.toThrow();
  });

  it("lee la lista de números de prueba", () => {
    expect(synth({ outboundAllowlist: "15550100001, 15550100002" }).config.outboundAllowlist).toEqual([
      "15550100001",
      "15550100002",
    ]);
  });
});
