# @lorry/actions

Lambdas del ciclo de cada caso (ADR-0011), todas en `src/lambdas.ts`:

- `decide`: entrega un TIMER al motor y devuelve cuántos segundos esperar.
- `registerWait`: paso `.waitForTaskToken`; guarda el token para que un mensaje pueda despertar el caso antes.
- `stuckMonitor`: cada 5 minutos publica OpenCases / OverdueTimers / StaleCases (EMF).

La lógica vive en `src/cycle.ts` (sin AWS) y se prueba con el sistema local.
