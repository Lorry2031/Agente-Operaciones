# Plantillas de WhatsApp para registrar en Meta

> Borrador para iniciar el registro **ya**: la aprobación de Meta toma desde minutos hasta días, y sin
> plantillas aprobadas el agente no puede escribirle a aliados, carros talleres ni coordinadores fuera de
> la ventana de 24 horas. Los textos se pueden ajustar; si cambian los nombres o el orden de las variables,
> hay que actualizar el código.

Reglas de Meta tenidas en cuenta: categoría **Utility**, idioma `es`, variables `{{n}}` consecutivas, los
parámetros no pueden contener saltos de línea (el código los sanea), máximo 1.024 caracteres en el cuerpo,
y un texto fijo suficiente alrededor de las variables (Meta rechaza plantillas con demasiadas variables).

Los mensajes al **conductor** dentro de la conversación no necesitan plantilla (él escribió primero y la
ventana de 24 horas está abierta). Se registran solo las de contingencia marcadas abajo.

## 1. `lorry_orden_aliado`: orden al aliado

Botones de respuesta rápida: **Aceptar** · **Rechazar**

```
ORDEN LORRY #{{1}}
Servicio: {{2}} · Tarifa: ${{3}}
Vehículo: {{4}} · Cliente: {{5}}
Llanta: posición {{6}} · Medida: {{7}}
Ubicación: {{8}} · Referencia: {{9}}
Conductor: {{10}} · {{11}}
Toca Aceptar o Rechazar (también puedes responder 1 o 2). Al terminar, envía foto de la llanta instalada y de la placa.
```

## 2. `lorry_disponibilidad_carro_taller`: consulta de disponibilidad

Botones: **Disponible** · **No disponible**

```
Servicio Lorry #{{1}}: {{2}} para el vehículo {{3}} en {{4}}.
¿Estás disponible para atenderlo? Si tocas Disponible te pediremos tu ubicación actual para calcular el tiempo de llegada.
```

## 3. `lorry_orden_carro_taller`: orden al carro taller

Botones: **Voy en camino** · **No puedo**

```
ORDEN LORRY #{{1}}
Servicio: {{2}}
Vehículo: {{3}} · Cliente: {{4}}
Llanta: posición {{5}} · Medida: {{6}}
Ubicación: {{7}} · Referencia: {{8}}
Conductor: {{9}} · {{10}}
Al terminar, envía foto de la llanta instalada y de la placa.
```

## 4. `lorry_aprobacion_coordinador`: solicitud de aprobación

Botones: **Aprobar recomendada** · **Ver opciones** · **Lo gestiono yo**

```
Aprobación requerida · Caso #{{1}}
Cliente: {{2}} · Placa: {{3}}
Novedad: {{4}} · Ubicación: {{5}}
Motivo: {{6}}
Recomendada: {{7}}
Toca Ver opciones para comparar costo y tiempo de llegada de cada alternativa.
```

"Ver opciones" abre la ventana de 24 horas; el agente envía entonces una lista interactiva con las opciones.
"Lo gestiono yo" deja el caso en manos del coordinador (el agente deja de despachar y le pregunta cada
30 minutos si ya se resolvió). No hay "No aprobar": rechazar sin alternativa dejaría al conductor sin
atención; para descartar la recomendada se elige otra opción o se toma el caso.

## 4b. `lorry_decision_coordinador`: decisión que no es aprobación de costo

Usos: placa sin contrato o no registrada, fuera de catálogo, foto no concluyente, aliados agotados,
retraso del recurso, cierre sin confirmación del conductor.

Botones: **Ver opciones** · **Lo gestiono yo**

```
Caso #{{1}} necesita tu decisión.
Cliente: {{2}} · Placa: {{3}}
Motivo: {{4}}
Toca Ver opciones para elegir cómo seguir o Lo gestiono yo para tomar el caso.
```

## 5. `lorry_escalamiento_urgente`: accidente o riesgo para personas

Botón: **Lo tomo**

```
URGENTE · Caso #{{1}}
{{2}} reporta: {{3}}
Placa: {{4}} · Ubicación: {{5}}
El conductor está siendo acompañado por el agente. Toca Lo tomo para hacerte cargo.
```

## 6. `lorry_recordatorio_pendiente`: insistencia (carro taller, aliado, coordinador o director)

Botón: **Ver servicio**

```
Tienes un servicio pendiente de Lorry (caso #{{1}}): {{2}}. Por favor responde lo antes posible; hay un vehículo detenido esperando.
```

## 7. `lorry_ubicar_carro_taller`: al director para ubicar al equipo

Botón: **Entendido**

```
Caso #{{1}}: ningún carro taller ha respondido en {{2}} minutos ({{3}}). ¿Puedes ubicar al equipo? Si no hay respuesta, se asignará un aliado a los {{4}} minutos.
```

## 8. `lorry_resumen_cierre`: resumen de cierre al coordinador

```
SERVICIO CERRADO #{{1}}
{{2}} · {{3}} · {{4}}
Novedad: {{5}} · Posición: {{6}} · Ubicación: {{7}}
Recurso: {{8}} · Tarifa: ${{9}}
Tiempos: reporte {{10}}, asignación {{11}}, llegada {{12}}, cierre {{13}}
Evidencias: {{14}}
Posible causa atribuible al cliente: {{15}} · Reincidencia: {{16}}
```

## 9. `lorry_cierre_sin_evidencia`: caso cerrado porque el conductor no envió fotos

Botones: **Despachar igual**, **Enterado**. «Despachar igual» abre una orden nueva con los mismos datos,
autorizada sin fotos por quien lo toca.

```
Caso #{{1}} cerrado sin evidencia: el conductor {{2}} ({{3}}) no envió las fotos de llanta y placa.
Vehículo: {{4}} · Novedad: {{5}}
Ubicación: {{6}}
¿Quieres despachar el servicio de todas formas?
```

## Contingencia para conductores (fuera de la ventana de 24 horas)

| Nombre                     | Uso                                                           | Texto                                                                                                                                           |
| -------------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `lorry_continuar_whatsapp` | Fase 3: después de una llamada de voz                         | `Hola, recibimos tu llamada en Lorry Operaciones. Continuemos por aquí para atenderte más rápido: ¿me confirmas la placa del vehículo ({{1}})?` |
| `lorry_actualizacion_caso` | Caso largo que supera 24 horas                                | `Actualización de tu caso Lorry #{{1}}: {{2}}`                                                                                                  |
| `lorry_confirmar_cierre`   | Confirmación final tardía. Botones: **Sí, ya rueda** · **No** | `Caso Lorry #{{1}}: el técnico reportó el servicio terminado. ¿Tu vehículo ya está rodando?`                                                    |

## Pasos de registro

1. Meta Business Manager → WhatsApp Manager → Plantillas de mensajes → Crear plantilla.
2. Categoría Utility, idioma Español (`es`), nombre exacto de esta lista.
3. Pegar el cuerpo, agregar los botones de respuesta rápida en el orden indicado y valores de ejemplo
   ficticios para cada variable.
4. Anotar el estado de aprobación en el runbook.
