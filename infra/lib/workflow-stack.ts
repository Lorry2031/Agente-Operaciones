import {
  ArnFormat,
  CfnOutput,
  Duration,
  RemovalPolicy,
  SecretValue,
  Stack,
  type StackProps,
} from "aws-cdk-lib";
import { EventBus, Rule, Schedule } from "aws-cdk-lib/aws-events";
import { FirehoseDeliveryStream, LambdaFunction } from "aws-cdk-lib/aws-events-targets";
import { PolicyStatement, type IGrantable } from "aws-cdk-lib/aws-iam";
import { Compression, DeliveryStream, S3Bucket } from "aws-cdk-lib/aws-kinesisfirehose";
import { BlockPublicAccess, Bucket, BucketEncryption, StorageClass } from "aws-cdk-lib/aws-s3";
import { Secret } from "aws-cdk-lib/aws-secretsmanager";
import {
  Choice,
  Condition,
  DefinitionBody,
  Errors,
  Fail,
  IntegrationPattern,
  JsonPath,
  StateMachine,
  Succeed,
  TaskInput,
  Timeout,
} from "aws-cdk-lib/aws-stepfunctions";
import { LambdaInvoke } from "aws-cdk-lib/aws-stepfunctions-tasks";
import { Construct } from "constructs";
import type { StageConfig } from "./config.js";
import { ServiceFunction } from "./constructs/service-function.js";
import type { DataStack } from "./data-stack.js";

/**
 * Ciclo de cada caso (ADR-0003, detalle en ADR-0011): una ejecución de Step Functions por caso que
 * alterna «Decidir» (motor de reglas) y «Esperar» (task token con timeout = próximo despertar).
 * También el bus de eventos → Firehose → S3 (data lake para Power BI) y el monitor de casos atascados.
 */
export class WorkflowStack extends Stack {
  readonly stateMachine: StateMachine;
  readonly stateMachineArn: string;
  readonly eventBus: EventBus;
  readonly whatsappSecret: Secret;
  readonly dataLakeBucket: Bucket;
  readonly decideFn: ServiceFunction;
  /** Variables que necesita cualquier Lambda que arme el sistema (packages/aws readEnv). */
  readonly systemEnvironment: Record<string, string>;

  constructor(
    scope: Construct,
    id: string,
    config: StageConfig,
    private readonly data: DataStack,
    props?: StackProps,
  ) {
    super(scope, id, props);

    // El token y el phoneNumberId se cargan a mano (runbook). Mientras tengan el marcador, el canal
    // se niega a enviar: nunca hay credenciales en el repositorio.
    this.whatsappSecret = new Secret(this, "WhatsAppApiSecret", {
      secretName: `lorry/${config.stage}/whatsapp-api`,
      description:
        "WhatsApp Cloud API: accessToken del usuario de sistema y phoneNumberId (cargar manualmente)",
      secretObjectValue: {
        accessToken: SecretValue.unsafePlainText("REEMPLAZAR_CON_TOKEN_DE_SISTEMA"),
        phoneNumberId: SecretValue.unsafePlainText("REEMPLAZAR_CON_PHONE_NUMBER_ID"),
      },
    });

    // Data lake: solo eventos de métricas (ids de caso, estados, tiempos), sin teléfonos ni textos.
    this.dataLakeBucket = new Bucket(this, "DataLakeBucket", {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: config.isProduction,
      removalPolicy: config.isProduction ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
      autoDeleteObjects: !config.isProduction,
      lifecycleRules: [
        {
          id: "events-archive",
          transitions: [{ storageClass: StorageClass.INFREQUENT_ACCESS, transitionAfter: Duration.days(90) }],
        },
      ],
    });
    this.eventBus = new EventBus(this, "CaseEvents", { eventBusName: `lorry-operaciones-${config.stage}` });
    const delivery = new DeliveryStream(this, "CaseEventsToS3", {
      destination: new S3Bucket(this.dataLakeBucket, {
        dataOutputPrefix: "events/year=!{timestamp:yyyy}/month=!{timestamp:MM}/day=!{timestamp:dd}/",
        errorOutputPrefix: "errors/!{firehose:error-output-type}/!{timestamp:yyyy}/!{timestamp:MM}/",
        bufferingInterval: Duration.minutes(5),
        compression: Compression.GZIP,
      }),
    });
    new Rule(this, "CaseEventsRule", {
      eventBus: this.eventBus,
      eventPattern: { source: ["lorry.operaciones"] },
      targets: [new FirehoseDeliveryStream(delivery)],
    });

    // El ARN se arma por nombre para evitar el ciclo máquina → Lambda → ARN de la máquina.
    const stateMachineName = `lorry-casos-${config.stage}`;
    this.stateMachineArn = Stack.of(this).formatArn({
      service: "states",
      resource: "stateMachine",
      resourceName: stateMachineName,
      arnFormat: ArnFormat.COLON_RESOURCE_NAME,
    });

    this.systemEnvironment = {
      CASES_TABLE: data.casesTable.tableName,
      MESSAGES_TABLE: data.messagesTable.tableName,
      DEDUP_TABLE: data.dedupTable.tableName,
      DIRECTORY_TABLE: data.directoryTable.tableName,
      CATALOG_TABLE: data.catalogTable.tableName,
      CONFIG_TABLE: data.configTable.tableName,
      MEDIA_BUCKET: data.mediaBucket.bucketName,
      EVENT_BUS: this.eventBus.eventBusName,
      STATE_MACHINE_ARN: this.stateMachineArn,
      WHATSAPP_SECRET_ID: this.whatsappSecret.secretArn,
      OUTBOUND_MODE: config.outboundMode,
      OUTBOUND_ALLOWLIST: config.outboundAllowlist.join(","),
      MESSAGE_RETENTION_DAYS: String(config.messageRetentionDays),
    };

    const actionFn = (name: string, handler: string, timeout: Duration) => {
      const fn = new ServiceFunction(this, name, {
        stage: config.stage,
        entryFromRoot: "services/actions/src/lambdas.ts",
        handler,
        timeout,
        environment: this.systemEnvironment,
      });
      this.grantCaseSystem(fn);
      return fn;
    };
    this.decideFn = actionFn("Decide", "decide", Duration.seconds(60));
    const registerWaitFn = actionFn("RegisterWait", "registerWait", Duration.seconds(15));
    const stuckMonitorFn = actionFn("StuckMonitor", "stuckMonitor", Duration.seconds(60));

    const decide = new LambdaInvoke(this, "Decidir", {
      lambdaFunction: this.decideFn,
      payload: TaskInput.fromObject({ caseId: JsonPath.stringAt("$.caseId") }),
      payloadResponseOnly: true,
    });
    decide.addRetry({ errors: [Errors.ALL], interval: Duration.seconds(5), maxAttempts: 5, backoffRate: 2 });
    const wait = new LambdaInvoke(this, "Esperar", {
      lambdaFunction: registerWaitFn,
      integrationPattern: IntegrationPattern.WAIT_FOR_TASK_TOKEN,
      payload: TaskInput.fromObject({
        caseId: JsonPath.stringAt("$.caseId"),
        token: JsonPath.taskToken,
        waitSeconds: JsonPath.numberAt("$.waitSeconds"),
      }),
      taskTimeout: Timeout.at("$.waitSeconds"),
      resultPath: JsonPath.DISCARD,
    });
    wait.addRetry({
      errors: [Errors.TASKS_FAILED],
      interval: Duration.seconds(5),
      maxAttempts: 3,
      backoffRate: 2,
    });
    // Vencer la espera ES el despertar normal: se vuelve a decidir.
    wait.addCatch(decide, { errors: [Errors.TIMEOUT], resultPath: JsonPath.DISCARD });
    decide.addCatch(new Fail(this, "ErrorDecidiendo", { error: "DecideFailed" }), { errors: [Errors.ALL] });
    wait.next(decide);
    const definition = decide.next(
      new Choice(this, "¿Caso cerrado?")
        .when(Condition.booleanEquals("$.done", true), new Succeed(this, "Cerrado"))
        .otherwise(wait),
    );

    this.stateMachine = new StateMachine(this, "CaseCycle", {
      stateMachineName,
      definitionBody: DefinitionBody.fromChainable(definition),
      tracingEnabled: true,
      // Un caso dura horas; el tope evita ejecuciones huérfanas eternas.
      timeout: Duration.days(14),
    });

    new Rule(this, "StuckMonitorSchedule", {
      schedule: Schedule.rate(Duration.minutes(5)),
      targets: [new LambdaFunction(stuckMonitorFn)],
    });

    new CfnOutput(this, "WhatsAppSecretName", { value: this.whatsappSecret.secretName });
    new CfnOutput(this, "DataLakeBucketName", { value: this.dataLakeBucket.bucketName });
  }

  /** Permisos mínimos para armar el sistema (motor, enrutador, despertador, métricas). */
  grantCaseSystem(grantee: IGrantable): void {
    const d = this.data;
    d.casesTable.grantReadWriteData(grantee);
    d.messagesTable.grantReadWriteData(grantee);
    d.dedupTable.grantReadWriteData(grantee);
    d.directoryTable.grantReadData(grantee);
    d.catalogTable.grantReadData(grantee);
    d.configTable.grantReadData(grantee);
    d.mediaBucket.grantReadWrite(grantee, "media/*");
    this.eventBus.grantPutEventsTo(grantee);
    this.whatsappSecret.grantRead(grantee);
    grantee.grantPrincipal.addToPrincipalPolicy(
      new PolicyStatement({ actions: ["states:StartExecution"], resources: [this.stateMachineArn] }),
    );
    // Las APIs de task token no admiten permisos por recurso.
    grantee.grantPrincipal.addToPrincipalPolicy(
      new PolicyStatement({ actions: ["states:SendTaskSuccess"], resources: ["*"] }),
    );
  }
}
