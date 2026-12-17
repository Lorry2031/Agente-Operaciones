/** Payloads con la forma real de WhatsApp Cloud API (datos ficticios). */
export const PHONE_NUMBER_ID = "100000000000001";

export function webhookWith(messages: unknown[], statuses: unknown[] = []) {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "WABA_ID",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { display_phone_number: "15550000000", phone_number_id: PHONE_NUMBER_ID },
              contacts: [{ profile: { name: "Conductor Prueba" }, wa_id: "573001112233" }],
              messages,
              statuses,
            },
          },
        ],
      },
    ],
  };
}

export const textMessage = (id = "wamid.TEXT1", body = "Se me pinchó una llanta") => ({
  from: "573001112233",
  id,
  timestamp: "1765900000",
  type: "text",
  text: { body },
});
