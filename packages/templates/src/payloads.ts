/**
 * IDs de los botones y filas interactivas. Vuelven en el webhook cuando alguien toca una opción, así
 * que las respuestas de recursos y coordinadores se enrutan sin pasar por el LLM (ADR-0010).
 *
 * Formato `<TIPO>:<orden>[:<valor>]`: corto (WhatsApp admite 256 caracteres), sin datos personales
 * y sin task tokens. El motor verifica además que quien responde sea el destinatario esperado.
 */
export type ButtonReply =
  | { kind: "WORKSHOP_AVAILABILITY"; order: string; available: boolean }
  | { kind: "WORKSHOP_ORDER"; order: string; accepted: boolean }
  | { kind: "ALLY_ORDER"; order: string; accepted: boolean }
  | { kind: "STAFF_OPTION"; order: string; optionId: string }
  | { kind: "STAFF_SHOW_OPTIONS"; order: string }
  | { kind: "RESOURCE_ARRIVED"; order: string }
  | { kind: "RESOURCE_ON_THE_WAY"; order: string }
  | { kind: "DRIVER_CONFIRMATION"; order: string; rolling: boolean }
  | { kind: "DRIVER_RATING"; order: string; rating: number }
  | { kind: "VIEW"; order: string }
  | { kind: "ACK"; order: string }
  /** Coordinador: «Despachar igual» un caso cerrado sin evidencia. */
  | { kind: "REDISPATCH"; order: string };

export const payload = {
  workshopAvailability: (order: string, available: boolean) => `WS:${order}:${available ? "Y" : "N"}`,
  workshopOrder: (order: string, accepted: boolean) => `WSO:${order}:${accepted ? "GO" : "NO"}`,
  allyOrder: (order: string, accepted: boolean) => `ORD:${order}:${accepted ? "A" : "R"}`,
  staffOption: (order: string, optionId: string) => `APR:${order}:${optionId}`,
  staffShowOptions: (order: string) => `ESC:${order}:LIST`,
  arrived: (order: string) => `ARR:${order}`,
  onTheWay: (order: string) => `OTW:${order}`,
  driverConfirmation: (order: string, rolling: boolean) => `CNF:${order}:${rolling ? "Y" : "N"}`,
  rating: (order: string, rating: number) => `RAT:${order}:${rating}`,
  view: (order: string) => `VIEW:${order}`,
  ack: (order: string) => `ACK:${order}`,
  redispatch: (order: string) => `RDP:${order}`,
};

const ORDER = "([A-Za-z0-9-]{1,32})";
const PATTERNS: Array<[RegExp, (m: RegExpMatchArray) => ButtonReply]> = [
  [
    new RegExp(`^WS:${ORDER}:(Y|N)$`),
    (m) => ({ kind: "WORKSHOP_AVAILABILITY", order: m[1]!, available: m[2] === "Y" }),
  ],
  [
    new RegExp(`^WSO:${ORDER}:(GO|NO)$`),
    (m) => ({ kind: "WORKSHOP_ORDER", order: m[1]!, accepted: m[2] === "GO" }),
  ],
  [new RegExp(`^ORD:${ORDER}:(A|R)$`), (m) => ({ kind: "ALLY_ORDER", order: m[1]!, accepted: m[2] === "A" })],
  [new RegExp(`^ESC:${ORDER}:LIST$`), (m) => ({ kind: "STAFF_SHOW_OPTIONS", order: m[1]! })],
  [
    new RegExp(`^APR:${ORDER}:([A-Za-z0-9:_-]{1,64})$`),
    (m) => ({ kind: "STAFF_OPTION", order: m[1]!, optionId: m[2]! }),
  ],
  [new RegExp(`^ARR:${ORDER}$`), (m) => ({ kind: "RESOURCE_ARRIVED", order: m[1]! })],
  [new RegExp(`^OTW:${ORDER}$`), (m) => ({ kind: "RESOURCE_ON_THE_WAY", order: m[1]! })],
  [
    new RegExp(`^CNF:${ORDER}:(Y|N)$`),
    (m) => ({ kind: "DRIVER_CONFIRMATION", order: m[1]!, rolling: m[2] === "Y" }),
  ],
  [
    new RegExp(`^RAT:${ORDER}:([1-5])$`),
    (m) => ({ kind: "DRIVER_RATING", order: m[1]!, rating: Number(m[2]) }),
  ],
  [new RegExp(`^VIEW:${ORDER}$`), (m) => ({ kind: "VIEW", order: m[1]! })],
  [new RegExp(`^ACK:${ORDER}$`), (m) => ({ kind: "ACK", order: m[1]! })],
  [new RegExp(`^RDP:${ORDER}$`), (m) => ({ kind: "REDISPATCH", order: m[1]! })],
];

export function parseButtonReply(id: string): ButtonReply | null {
  for (const [re, build] of PATTERNS) {
    const m = id.match(re);
    if (m) return build(m);
  }
  return null;
}
