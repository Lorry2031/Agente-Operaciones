import { Duration, Stack, type StackProps } from "aws-cdk-lib";
import { Alarm, ComparisonOperator, Metric, TreatMissingData } from "aws-cdk-lib/aws-cloudwatch";
import { SnsAction } from "aws-cdk-lib/aws-cloudwatch-actions";
import { Topic } from "aws-cdk-lib/aws-sns";
import { EmailSubscription } from "aws-cdk-lib/aws-sns-subscriptions";
import { Construct } from "constructs";
import type { StageConfig } from "./config.js";
import type { MessagingStack } from "./messaging-stack.js";
import type { WorkflowStack } from "./workflow-stack.js";

/**
 * Alarmas operativas. Casos atascados (criterio 9): el monitor publica OverdueTimers cada 5 min;
 * si un caso tiene un despertar vencido es porque su ciclo dejó de correr.
 */
export class ObservabilityStack extends Stack {
  readonly alarmTopic: Topic;

  constructor(
    scope: Construct,
    id: string,
    config: StageConfig,
    messaging: MessagingStack,
    workflow: WorkflowStack,
    props?: StackProps,
  ) {
    super(scope, id, props);
    this.alarmTopic = new Topic(this, "AlarmTopic", {
      displayName: `Lorry Operaciones ${config.stage} - alarmas`,
    });
    if (config.alarmEmail) this.alarmTopic.addSubscription(new EmailSubscription(config.alarmEmail));
    const action = new SnsAction(this.alarmTopic);

    const alarm = (
      name: string,
      metric: Metric,
      threshold: number,
      description: string,
      evaluationPeriods = 1,
    ) =>
      new Alarm(this, name, {
        metric,
        threshold,
        evaluationPeriods,
        comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: TreatMissingData.NOT_BREACHING,
        alarmDescription: description,
      }).addAlarmAction(action);

    alarm(
      "IngressErrors",
      messaging.ingress.metricErrors({ period: Duration.minutes(5) }),
      1,
      "Errores en el webhook de entrada: Meta reintentará, pero puede haber mensajes demorados.",
    );
    alarm(
      "WebhookApi5xx",
      new Metric({
        namespace: "AWS/ApiGateway",
        metricName: "5xx",
        dimensionsMap: { ApiId: messaging.api.apiId },
        statistic: "Sum",
        period: Duration.minutes(5),
      }),
      3,
      "Respuestas 5xx del API de webhooks.",
    );
    alarm(
      "InboundDlqNotEmpty",
      messaging.inboundDlq.metricApproximateNumberOfMessagesVisible({ period: Duration.minutes(1) }),
      1,
      "Hay mensajes de conductores en la DLQ: nadie los está atendiendo.",
    );
    alarm(
      "InboundQueueAge",
      messaging.inboundQueue.metricApproximateAgeOfOldestMessage({ period: Duration.minutes(1) }),
      60,
      "Mensajes esperando más de 60 s en la cola: el conductor no está recibiendo respuesta.",
    );
    alarm(
      "WorkerErrors",
      messaging.worker.metricErrors({ period: Duration.minutes(5) }),
      1,
      "Errores en el agent-worker.",
    );
    alarm(
      "OverdueTimers",
      new Metric({
        namespace: "Lorry/Operaciones",
        metricName: "OverdueTimers",
        dimensionsMap: { Stage: config.stage },
        statistic: "Maximum",
        period: Duration.minutes(5),
      }),
      1,
      "Hay casos con un tiempo vencido sin atender: su ciclo no está corriendo (runbook: casos atascados).",
      2,
    );
    alarm(
      "CaseCycleFailed",
      workflow.stateMachine.metricFailed({ period: Duration.minutes(5) }),
      1,
      "Falló el ciclo de un caso: ese caso ya no avanza solo. Atenderlo a mano.",
    );
    alarm(
      "DecideErrors",
      workflow.decideFn.metricErrors({ period: Duration.minutes(5) }),
      3,
      "Errores repetidos al evaluar casos.",
    );
  }
}
