# Decisiones y pendientes

## Decididos

| Tema                      | Decisión                                                    | Fecha      |
| ------------------------- | ----------------------------------------------------------- | ---------- |
| Región AWS                | us-east-1                                                   | 2026-12-16 |
| Proveedor de Claude       | Amazon Bedrock (ADR-0002)                                   | 2026-12-16 |
| Arquitectura del despacho | Lógica pura en TS + Step Functions como ejecutor (ADR-0003) | 2026-12-16 |

## Abiertos (bloquean la fase 1 o se resuelven con configuración)

1. Estándares de Infinity Tech: lenguaje, CI/CD, cuentas AWS (se asumió TypeScript + GitHub Actions).
2. Formato real de las exportaciones de Control Center y del módulo de aliados (se validará el importador).
3. Tarifa o costo interno de los carros talleres para comparar contra el tope.
4. Varias confirmaciones de carros talleres: ¿primero que confirme o ventana corta (90 s) para elegir el más cercano?
5. Minutos 5–10 sin voz en el MVP: recordatorio por WhatsApp + director; ¿el minuto 10 es límite fijo?
   ¿Qué hacer con un carro taller que confirma después de asignado el aliado?
6. Aliados en secuencia (10 min c/u) vs. oferta simultánea a 2–3 con "primero que acepte".
7. Momento de la aprobación en copiloto (con candidato concreto, antes de la orden formal) y si el cambio
   de llanta puede aprobarse en paralelo con la búsqueda.
8. ¿La falta de foto bloquea el despacho? (propuesta: no; insistir y marcar; foto final sí obligatoria).
9. Conductor que nunca confirma: recordatorios y escalar para cierre manual.
10. Sección 10 del documento: IVA y desplazamiento en el tope, logística de la llanta de inventario,
    turnos de coordinadores, grupos de WhatsApp actuales, horarios de aliados.
11. Retención de fotos y conversaciones (validación legal).
