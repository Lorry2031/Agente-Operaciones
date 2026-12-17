# ADR-0008: Tiempos de llegada con Google Routes API (propuesto)

- Estado: propuesto (se implementa en la fase 1)
- Fecha: 2026-12-16

## Decisión propuesta

- `EtaProvider` con Google Routes API (`computeRouteMatrix`, con tráfico) como implementación principal.
- Pre-filtro por distancia en línea recta: solo los N aliados más cercanos (N = 8, configurable) pasan a
  la API de rutas, para controlar el costo.
- Respaldo con estimación en línea recta (factor de desvío y velocidad configurables) si la API falla.

## Por qué

- Cobertura y datos de tráfico de Google superiores en vías secundarias y zonas rurales de la Costa,
  donde ocurren muchos varados.
- El volumen es bajo (casos/día × ~10 candidatos), así que el costo mensual esperado es pequeño.
  **Los precios se deben verificar** en la página oficial antes de cerrar este ADR.

## Alternativas

- **Amazon Location Service** (datos de HERE): encaja en AWS (IAM, factura única) y es más barato, pero
  con menor precisión fuera de las vías principales. Propuesta: comparar ambos con casos reales durante el
  piloto; el cambio es transparente gracias a la interfaz.
