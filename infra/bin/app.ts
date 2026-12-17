import { App, Tags } from "aws-cdk-lib";
import { readStageConfig } from "../lib/config.js";
import { DataStack } from "../lib/data-stack.js";
import { MessagingStack } from "../lib/messaging-stack.js";
import { ObservabilityStack } from "../lib/observability-stack.js";
import { WorkflowStack } from "../lib/workflow-stack.js";

const app = new App();
const config = readStageConfig(app.node);
const env = { account: config.account, region: config.region };
const prefix = `LorryOps-${config.stage}`;

const data = new DataStack(app, `${prefix}-Data`, config, { env });
const workflow = new WorkflowStack(app, `${prefix}-Workflow`, config, data, { env });
const messaging = new MessagingStack(app, `${prefix}-Messaging`, config, data, workflow, { env });
new ObservabilityStack(app, `${prefix}-Observability`, config, messaging, workflow, { env });

Tags.of(app).add("project", "agente-operaciones");
Tags.of(app).add("stage", config.stage);
