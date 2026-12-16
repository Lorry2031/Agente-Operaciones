import { describe, expect, it } from "vitest";
import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { readStageConfig } from "../lib/config.js";
import { DataStack } from "../lib/data-stack.js";
import { MessagingStack } from "../lib/messaging-stack.js";
import { ObservabilityStack } from "../lib/observability-stack.js";

function synth(context: Record<string, unknown> = {}) {
  // Sin empaquetado de Lambdas en pruebas (se valida aparte con `cdk synth`).
  const app = new App({ context: { "aws:cdk:bundling-stacks": [], stage: "staging", ...context } });
  const config = readStageConfig(app.node);
  const env = { account: "111111111111", region: config.region };
  const data = new DataStack(app, "Data", config, { env });
  const messaging = new MessagingStack(app, "Messaging", config, data, { env });
  const obs = new ObservabilityStack(app, "Obs", config, messaging, { env });
  return {
    data: Template.fromStack(data),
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
      VisibilityTimeout: 360,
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

  it("el worker arranca en dry-run y apunta a Claude en Bedrock", () => {
    t.messaging.hasResourceProperties("AWS::Lambda::Function", {
      Environment: {
        Variables: Match.objectLike({
          OUTBOUND_MODE: "dry-run",
          LLM_MODEL_ID: "anthropic.claude-sonnet-5-5",
        }),
      },
    });
  });
});

describe("ObservabilityStack", () => {
  it("crea alarmas de errores, 5xx, DLQ y antigüedad de la cola", () => {
    t.obs.resourceCountIs("AWS::CloudWatch::Alarm", 5);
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
});
