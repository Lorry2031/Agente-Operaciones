import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import {
  AttributeType,
  BillingMode,
  ProjectionType,
  Table,
  TableEncryption,
  type TableProps,
} from "aws-cdk-lib/aws-dynamodb";
import { BlockPublicAccess, Bucket, BucketEncryption, EventType, StorageClass } from "aws-cdk-lib/aws-s3";
import { LambdaDestination } from "aws-cdk-lib/aws-s3-notifications";
import { Construct } from "constructs";
import type { StageConfig } from "./config.js";
import { ServiceFunction } from "./constructs/service-function.js";

/**
 * Datos del sistema (ADR-0005): pocas tablas por patrón de acceso, todas on-demand, con PITR y
 * cifrado. Buckets privados con retención explícita.
 */
export class DataStack extends Stack {
  readonly casesTable: Table;
  readonly messagesTable: Table;
  readonly dedupTable: Table;
  readonly directoryTable: Table;
  readonly catalogTable: Table;
  readonly configTable: Table;
  readonly mediaBucket: Bucket;
  readonly importsBucket: Bucket;

  constructor(
    scope: Construct,
    id: string,
    private readonly config: StageConfig,
    props?: StackProps,
  ) {
    super(scope, id, props);
    const removalPolicy = config.isProduction ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;
    const table = (name: string, props: Omit<TableProps, "billingMode">) =>
      new Table(this, name, {
        billingMode: BillingMode.PAY_PER_REQUEST,
        encryption: TableEncryption.AWS_MANAGED,
        pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
        removalPolicy,
        ...props,
      });

    // Casos: un ítem por caso + contador del número de orden. Índices para el caso activo de un
    // teléfono y para detectar casos atascados por estado/fecha.
    this.casesTable = table("Cases", { partitionKey: { name: "pk", type: AttributeType.STRING } });
    this.casesTable.addGlobalSecondaryIndex({
      indexName: "byPhone",
      partitionKey: { name: "driverPhone", type: AttributeType.STRING },
      sortKey: { name: "createdAt", type: AttributeType.NUMBER },
    });
    this.casesTable.addGlobalSecondaryIndex({
      indexName: "byStatus",
      partitionKey: { name: "status", type: AttributeType.STRING },
      sortKey: { name: "updatedAt", type: AttributeType.NUMBER },
      projectionType: ProjectionType.KEYS_ONLY,
    });

    this.messagesTable = table("Messages", {
      partitionKey: { name: "pk", type: AttributeType.STRING },
      sortKey: { name: "sk", type: AttributeType.STRING },
      timeToLiveAttribute: "expiresAt",
    });
    this.messagesTable.addGlobalSecondaryIndex({
      indexName: "byCase",
      partitionKey: { name: "caseId", type: AttributeType.STRING },
      sortKey: { name: "sk", type: AttributeType.STRING },
    });

    this.dedupTable = table("InboundDedup", {
      partitionKey: { name: "pk", type: AttributeType.STRING },
      timeToLiveAttribute: "expiresAt",
      // Datos efímeros: no requieren PITR.
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: false },
      removalPolicy: RemovalPolicy.DESTROY,
    });

    this.directoryTable = table("Directory", {
      partitionKey: { name: "pk", type: AttributeType.STRING },
      sortKey: { name: "sk", type: AttributeType.STRING },
    });
    this.directoryTable.addGlobalSecondaryIndex({
      indexName: "byPhone",
      partitionKey: { name: "phone", type: AttributeType.STRING },
    });
    this.directoryTable.addGlobalSecondaryIndex({
      indexName: "byType",
      partitionKey: { name: "entityType", type: AttributeType.STRING },
      sortKey: { name: "pk", type: AttributeType.STRING },
    });

    this.catalogTable = table("ServiceCatalog", {
      partitionKey: { name: "pk", type: AttributeType.STRING },
      sortKey: { name: "sk", type: AttributeType.STRING },
    });
    this.catalogTable.addGlobalSecondaryIndex({
      indexName: "byType",
      partitionKey: { name: "entityType", type: AttributeType.STRING },
      sortKey: { name: "pk", type: AttributeType.STRING },
    });

    this.configTable = table("Config", { partitionKey: { name: "pk", type: AttributeType.STRING } });

    const bucketDefaults = {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: config.isProduction,
      removalPolicy,
      autoDeleteObjects: !config.isProduction,
    };

    // Eventos crudos (raw/) y evidencias (media/: fotos, audios, transcripciones).
    this.mediaBucket = new Bucket(this, "MediaBucket", {
      ...bucketDefaults,
      lifecycleRules: [
        { id: "raw-events", prefix: "raw/", expiration: Duration.days(config.rawEventRetentionDays) },
        {
          // Las fotos de cierre son soporte contable: se conservan (retención final PENDIENTE de legal)
          // y pasan a almacenamiento de acceso infrecuente para abaratar.
          id: "media-archive",
          prefix: "media/",
          transitions: [{ storageClass: StorageClass.INFREQUENT_ACCESS, transitionAfter: Duration.days(90) }],
        },
      ],
    });

    this.importsBucket = new Bucket(this, "ImportsBucket", {
      ...bucketDefaults,
      lifecycleRules: [{ id: "old-imports", expiration: Duration.days(180) }],
    });

    const importer = new ServiceFunction(this, "Importer", {
      stage: config.stage,
      entryFromRoot: "services/importer/src/lambda.ts",
      timeout: Duration.minutes(5),
      memorySize: 1024,
      environment: {
        DIRECTORY_TABLE: this.directoryTable.tableName,
        CATALOG_TABLE: this.catalogTable.tableName,
      },
    });
    this.importsBucket.grantReadWrite(importer);
    this.directoryTable.grantReadWriteData(importer);
    this.catalogTable.grantReadWriteData(importer);
    this.importsBucket.addEventNotification(EventType.OBJECT_CREATED, new LambdaDestination(importer), {
      prefix: "imports/",
      suffix: ".csv",
    });

    new CfnOutput(this, "ImportsBucketName", { value: this.importsBucket.bucketName });
  }
}
