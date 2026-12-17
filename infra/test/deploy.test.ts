import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const read = (rel: string) => parse(readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8"));

describe("rol de despliegue para GitHub (infra/bootstrap/github-deploy-role.yaml)", () => {
  const t = read("../bootstrap/github-deploy-role.yaml");
  const role = t.Resources.DeployRole.Properties;
  const trust = role.AssumeRolePolicyDocument.Statement[0];

  it("solo confía en este repositorio y en el environment staging, por OIDC", () => {
    expect(trust.Action).toBe("sts:AssumeRoleWithWebIdentity");
    expect(trust.Condition.StringEquals["token.actions.githubusercontent.com:aud"]).toBe("sts.amazonaws.com");
    expect(trust.Condition.StringEquals["token.actions.githubusercontent.com:sub"]).toEqual({
      "Fn::Sub": "repo:${GitHubRepository}:environment:${GitHubEnvironment}",
    });
    expect(t.Parameters.GitHubRepository.Default).toBe("Lorry2031/Agente-Operaciones");
    expect(t.Parameters.GitHubEnvironment.Default).toBe("staging");
  });

  it("no tiene más permiso que asumir los roles de cdk bootstrap", () => {
    expect(role.ManagedPolicyArns).toBeUndefined();
    const statements = role.Policies.flatMap(
      (p: { PolicyDocument: { Statement: unknown[] } }) => p.PolicyDocument.Statement,
    );
    expect(statements).toEqual([
      {
        Effect: "Allow",
        Action: "sts:AssumeRole",
        Resource: {
          "Fn::Sub":
            "arn:${AWS::Partition}:iam::${AWS::AccountId}:role/cdk-${CdkQualifier}-*-${AWS::AccountId}-${AWS::Region}",
        },
      },
    ]);
  });

  it("el proveedor OIDC es opcional (uno por cuenta)", () => {
    expect(t.Resources.GitHubOidcProvider.Condition).toBe("ShouldCreateOidcProvider");
    expect(t.Resources.GitHubOidcProvider.Properties.ClientIdList).toEqual(["sts.amazonaws.com"]);
  });
});

describe("flujo Desplegar staging (.github/workflows/deploy-staging.yml)", () => {
  const w = read("../../.github/workflows/deploy-staging.yml");
  const job = w.jobs.deploy;
  const runs: string[] = job.steps.map((s: { run?: string }) => s.run ?? "");

  it("solo a mano, desde main y con el environment protegido", () => {
    expect(Object.keys(w.on)).toEqual(["workflow_dispatch"]);
    expect(job.if).toBe("github.ref == 'refs/heads/main'");
    expect(job.environment).toBe("staging");
    expect(w.permissions).toEqual({ contents: "read", "id-token": "write" });
  });

  it("nunca ofrece envío real y arranca en dry-run", () => {
    const mode = w.on.workflow_dispatch.inputs.outbound_mode;
    expect(mode.options).toEqual(["dry-run", "allowlist"]);
    expect(mode.default).toBe("dry-run");
    expect(JSON.stringify(w)).not.toContain("outboundMode=live");
  });

  it("verifica antes de desplegar y no usa llaves de AWS", () => {
    const deployAt = runs.findIndex((r) => r.includes("cdk deploy"));
    for (const check of ["pnpm typecheck", "pnpm lint", "pnpm coverage"]) {
      const at = runs.indexOf(check);
      expect(at).toBeGreaterThanOrEqual(0);
      expect(at).toBeLessThan(deployAt);
    }
    const creds = job.steps.find((s: { uses?: string }) =>
      s.uses?.startsWith("aws-actions/configure-aws-credentials"),
    );
    expect(creds.with["role-to-assume"]).toBe("${{ vars.AWS_DEPLOY_ROLE_ARN }}");
    expect(JSON.stringify(w)).not.toMatch(/aws-access-key-id|aws-secret-access-key/);
    // Ningún valor de variables o secretos se interpola dentro de un comando (inyección): van por env.
    for (const r of runs) expect(r).not.toContain("${{");
    // Los números de prueba son datos personales: van como secreto, no como variable visible.
    expect(JSON.stringify(w)).not.toContain("vars.OUTBOUND_ALLOWLIST");
  });
});
