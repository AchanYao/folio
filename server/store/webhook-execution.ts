import type { DriverDispatchMetaDto } from "@shared/dto/execution-driver.js";

export type WebhookConfigGeneration = { connectionId: string; configGeneration: number };
export type WebhookDispatchRecord = {
  binding?: WebhookConfigGeneration;
  verdict?: DriverDispatchMetaDto;
  observation?: DriverDispatchMetaDto;
};

export function parseWebhookDispatch(raw: string | null | undefined): WebhookDispatchRecord {
  if (!raw) return {};
  try {
    const record = JSON.parse(raw) as WebhookDispatchRecord | null;
    if (!record || typeof record !== "object") return {};
    const binding = record.binding;
    if (binding && (typeof binding.connectionId !== "string" || !validGeneration(binding.configGeneration))) return {};
    return record;
  } catch {
    return {};
  }
}

export function validGeneration(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
