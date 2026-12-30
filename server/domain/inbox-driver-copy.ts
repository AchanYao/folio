import { UNRECONCILED_UNKNOWN_OUTCOME_BODY, UNRECONCILED_UNSUPPORTED_BODY } from "./workflow/rules.js";

export function unreconciledExecutionDetail(driverType: string | undefined, deliveryId: string, reasonBody: string | null | undefined) {
  if (driverType === "webhook") return {
    "zh-CN": `Webhook 派发结果未知，不会自动重发。请用派发 ID ${deliveryId} 与接收方核查；确认未受理后可打回重做。`,
    en: `The Webhook receipt is uncertain. Folio will not resend. Check delivery ${deliveryId} with the receiver before sending the stage back.`,
  };
  if (reasonBody === UNRECONCILED_UNKNOWN_OUTCOME_BODY) return {
    "zh-CN": UNRECONCILED_UNKNOWN_OUTCOME_BODY,
    en: "The remote create outcome is unknown, so Folio did not retry automatically. The original token is kept. Check Paseo first; if you confirm it never started, send the stage back.",
  };
  if (reasonBody === UNRECONCILED_UNSUPPORTED_BODY) return {
    "zh-CN": UNRECONCILED_UNSUPPORTED_BODY,
    en: "This host has no creation ledger, so Folio did not retry automatically. The original token is kept. Check Paseo first; if you confirm it never started, send the stage back.",
  };
  return {
    "zh-CN": "暂未在 Paseo 目录找到原代理，已保留原令牌等待自动对账；如确认远端未启动，可打回重做。",
    en: "The original Agent is not in the Paseo directory yet. Its token is kept for automatic reconciliation. If you confirm it did not start remotely, you can send it back.",
  };
}
