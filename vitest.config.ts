import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "packages/*/test/**/*.test.ts",
      "services/*/test/**/*.test.ts",
      "infra/test/**/*.test.ts",
      "tools/*/test/**/*.test.ts",
    ],
    testTimeout: 60_000,
    coverage: {
      provider: "v8",
      include: ["packages/*/src/**", "services/*/src/**"],
      exclude: ["**/index.ts"],
      thresholds: {
        // Criterio de aceptación 9: el motor de reglas se prueba completo.
        "packages/rules/src/**": { statements: 100, branches: 100, functions: 100, lines: 100 },
      },
    },
  },
});
