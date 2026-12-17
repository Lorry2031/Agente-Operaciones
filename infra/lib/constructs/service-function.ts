import { fileURLToPath } from "node:url";
import { Duration, RemovalPolicy } from "aws-cdk-lib";
import { Architecture, Runtime, Tracing } from "aws-cdk-lib/aws-lambda";
import { NodejsFunction, OutputFormat, type NodejsFunctionProps } from "aws-cdk-lib/aws-lambda-nodejs";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";
import { Construct } from "constructs";

export const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

export interface ServiceFunctionProps extends Omit<NodejsFunctionProps, "entry" | "runtime"> {
  /** Ruta relativa a la raíz del repositorio, ej. "services/ingress/src/lambda.ts". */
  entryFromRoot: string;
  stage: string;
}

/**
 * Lambda estándar del proyecto: Node.js 22, ARM64 (más barata), ESM, X-Ray, logs JSON con
 * retención definida (Ley 1581: nada se guarda indefinidamente).
 */
export class ServiceFunction extends NodejsFunction {
  constructor(scope: Construct, id: string, props: ServiceFunctionProps) {
    const logGroup = new LogGroup(scope, `${id}Logs`, {
      retention: RetentionDays.THREE_MONTHS,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    super(scope, id, {
      runtime: Runtime.NODEJS_22_X,
      architecture: Architecture.ARM_64,
      memorySize: 512,
      timeout: Duration.seconds(30),
      tracing: Tracing.ACTIVE,
      logGroup,
      projectRoot: REPO_ROOT,
      depsLockFilePath: `${REPO_ROOT}pnpm-lock.yaml`,
      entry: `${REPO_ROOT}${props.entryFromRoot}`,
      bundling: {
        format: OutputFormat.ESM,
        target: "node22",
        mainFields: ["module", "main"],
        sourceMap: true,
        // Algunas dependencias usan require(): shim para ESM.
        banner: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);",
        ...props.bundling,
      },
      ...props,
      environment: {
        STAGE: props.stage,
        NODE_OPTIONS: "--enable-source-maps",
        POWERTOOLS_LOG_LEVEL: "INFO",
        ...props.environment,
      },
    });
  }
}
