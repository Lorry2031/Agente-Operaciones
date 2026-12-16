import { Duration, Stack, type StackProps } from "aws-cdk-lib";
import { Alarm, ComparisonOperator, Metric, TreatMissingData } from "aws-cdk-lib/aws-cloudwatch";
import { SnsAction } from "aws-cdk-lib/aws-cloudwatch-actions";
import { Topic } from "aws-cdk-lib/aws-sns";
import { EmailSubscription } from "aws-cdk-lib/aws-sns-subscriptions";
import { Construct } from "constructs";
import type { StageConfig } from "./config.js";
import type { MessagingStack } from "./messaging-stack.js";

/**
 * Alarmas de la fase 0. La alarma de casos atascados (criterio 9) llega en la fase 1 con la
 * máquina de despacho, sobre el índice byStatus de Cases.
 */
export class ObservabilityStack extends Stack {
  readonly alarmTopic: Topic;

  constructor(
    scope: Construct,
    id: string,
    config: StageConfig,
    messaging: MessagingStack,
    props?: StackProps,
  ) {
    super(scope, id, props);
    this.alarmTopic = new Topic(this, "AlarmTopic", {
      displayName: `Lorry Operaciones ${config.stage} - alarmas`,
    });
    if (config.alarmEmail) this.alarmTopic.addSubscription(new EmailSubscription(config.alarmEmail));
    const action = new SnsAction(this.alarmTopic);

    const alarm = (name: string, metric: Metric, threshold: number, description: string) =>
      new Alarm(this, name, {
        metric,
        threshold,
        evaluationPeriods: 1,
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
  }
}
