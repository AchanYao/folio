import type { OutboundWebhookPayloadEventType } from "@shared/dto/outbound-webhooks.js";
import { createPinnedSignedHttpPost, type OutboundWebhookSendResult, type PinnedWebhookSendInput } from "./outbound-webhook-security.js";

export { classifyIpAddress, signOutboundWebhookBody, validateOutboundWebhookUrl } from "./outbound-webhook-security.js";
export type { IpClassification, OutboundWebhookLookup, OutboundWebhookLookupAddress, OutboundWebhookSecurityPolicy, OutboundWebhookSendResult, ValidatedOutboundWebhookUrl } from "./outbound-webhook-security.js";

export type OutboundWebhookSendInput = Omit<PinnedWebhookSendInput, "eventType" | "execution" | "customHeaders"> & { eventType: OutboundWebhookPayloadEventType };
export type OutboundWebhookSender = (input: OutboundWebhookSendInput) => Promise<OutboundWebhookSendResult>;

export function createOutboundWebhookSender(options: Parameters<typeof createPinnedSignedHttpPost>[0]): OutboundWebhookSender {
  const send = createPinnedSignedHttpPost(options);
  return async (input) => {
    const { deliveryPhase, externalRunId, ...result } = await send(input);
    void deliveryPhase;
    void externalRunId;
    return result;
  };
}
