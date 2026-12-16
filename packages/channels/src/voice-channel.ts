/**
 * Puerto de voz (fase 3: Twilio Programmable Voice). En el MVP solo existe la interfaz y un stub
 * que registra la intención de llamar, para que la máquina de despacho ya modele los intentos.
 */

export interface OutboundCallRequest {
  to: string;
  /** Texto que se reproduce (TTS), ej. "Tienes un servicio pendiente de Lorry...". */
  message: string;
  /** Referencia corta para correlacionar la respuesta DTMF ("marca 1 para confirmar"). */
  correlationId: string;
}

export type CallResult =
  | { status: "placed"; callId: string }
  | { status: "skipped"; reason: string };

export interface VoiceChannel {
  placeCall(request: OutboundCallRequest): Promise<CallResult>;
  /** Transfiere una llamada entrante en curso al coordinador de turno. */
  transfer(callId: string, to: string): Promise<void>;
}

export class NoopVoiceChannel implements VoiceChannel {
  readonly requested: OutboundCallRequest[] = [];

  async placeCall(request: OutboundCallRequest): Promise<CallResult> {
    this.requested.push(request);
    return { status: "skipped", reason: "voz no habilitada (fase 3)" };
  }

  async transfer(): Promise<void> {
    throw new Error("voz no habilitada (fase 3)");
  }
}
