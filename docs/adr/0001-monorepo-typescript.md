# ADR-0001: Monorepo TypeScript con pnpm

- Estado: aceptado (pendiente de validar contra estándares de Infinity Tech)
- Fecha: 2026-12-16

## Contexto

El sistema tiene infraestructura, lambdas, un motor de reglas, un simulador y evals. Las reglas de negocio
(topes, tiempos, escalamientos) necesitan tipado fuerte y pruebas.

## Decisión

- Un solo lenguaje: TypeScript (Node.js 22 en Lambda; mínimo Node 20) para infraestructura (AWS CDK),
  servicios, pruebas y herramientas.
- Monorepo con pnpm workspaces: `packages/*` (librerías puras), `services/*` (lambdas), `infra`, `tools/*`.
- Los paquetes exportan su código fuente (`exports: ./src/index.ts`); esbuild empaqueta cada Lambda.
  Sin pasos de compilación intermedios.
- Pruebas con vitest; validación de datos con zod; lint con typescript-eslint.
- TypeScript fijado en 6.x porque typescript-eslint aún no soporta TS 7.

## Alternativas descartadas

- **Python** para lambdas + TS para CDK: dos lenguajes, dos cadenas de herramientas, tipos duplicados.
- **Repos separados** por servicio: overhead de versionado entre paquetes que cambian juntos.
- **Nx / Turborepo**: útiles a mayor escala; hoy pnpm workspaces basta.

## Consecuencias

Si Infinity Tech tiene un estándar distinto (lenguaje, gestor de paquetes, CI/CD), este ADR se revisa
antes de la fase 1.
