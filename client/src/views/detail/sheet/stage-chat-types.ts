import type { CommentDto, CommentNotification } from "@shared/dto/collaboration";
import type { StageRunDto } from "@shared/dto/workflow";
import { chatDeliveryKey, sameChatBinding, type ChatBinding, type ChatDelivery, type ChatEntry } from "@shared/dto/stage-chat";

/** Run fields layered on top of the public run DTO by the human detail projection. */
export type SheetRun = {
  id: string;
  taskStageId: string;
  kind?: StageRunDto["kind"];
  status: string;
  connectionId: string | null;
  paseoAgentId: string | null;
  paseoEndpointGeneration?: number | null;
  spawnNonce: string | null;
  startedAt: string;
  finishedAt?: string | null;
  externalSession?: boolean;
  autoRejectParked?: StageRunDto["autoRejectParked"];
  paseoUnreachableAt?: StageRunDto["paseoUnreachableAt"];
  attempt?: number;
  driverType?: StageRunDto["driverType"];
  capabilities?: Pick<NonNullable<StageRunDto["capabilities"]>, "interactiveChat">;
  paseoAgentTitle?: string | null;
  provider?: string | null;
  deliverySummary?: string | null;
  lastMessage?: string | null;
};

export type SheetNotification = CommentNotification & { delivery?: Partial<ChatDelivery> };

export type StageLabel = { name: string; position: number };

export const STREAM_STATUS = ["idle", "connecting", "live", "reconnecting", "unavailable"] as const;
export type ChatStreamStatus = (typeof STREAM_STATUS)[number];

export function runBinding(run: Pick<SheetRun, "connectionId" | "paseoAgentId" | "paseoEndpointGeneration">): ChatBinding | null {
  const { connectionId, paseoAgentId, paseoEndpointGeneration } = run;
  if (!connectionId || !paseoAgentId) return null;
  if (typeof paseoEndpointGeneration !== "number" || !Number.isFinite(paseoEndpointGeneration)) return null;
  return { connectionId, endpointGeneration: paseoEndpointGeneration, agentId: paseoAgentId };
}

export function sessionKey(binding: ChatBinding): string {
  return `${binding.connectionId}\u0000${binding.endpointGeneration}\u0000${binding.agentId}`;
}

export function sameBinding(left: ChatBinding | null | undefined, right: ChatBinding | null | undefined): boolean {
  return Boolean(left && right && sameChatBinding(left, right));
}

export function deliveryKey(delivery: ChatDelivery): string {
  return chatDeliveryKey(delivery);
}

export function bindingDeliveryKey(binding: ChatBinding, messageId: string): string {
  return deliveryKey({ ...binding, messageId });
}

export function completeDelivery(value: Partial<ChatDelivery> | null | undefined): ChatDelivery | null {
  if (!value) return null;
  const { connectionId, endpointGeneration, agentId, messageId } = value;
  if (typeof connectionId !== "string" || !connectionId) return null;
  if (typeof endpointGeneration !== "number" || !Number.isFinite(endpointGeneration)) return null;
  if (typeof agentId !== "string" || !agentId) return null;
  if (typeof messageId !== "string" || !messageId) return null;
  return { connectionId, endpointGeneration, agentId, messageId };
}

export function interactiveCapable(run: Pick<SheetRun, "kind" | "driverType" | "capabilities"> | null | undefined): boolean {
  if (!run) return false;
  if (run.kind && run.kind !== "agent") return false;
  if (run.driverType && run.driverType !== "paseo") return false;
  return run.capabilities?.interactiveChat !== false;
}

export function isOpenRun(run: Pick<SheetRun, "status"> | null | undefined): boolean {
  return Boolean(run && (run.status === "running" || run.status === "awaiting_delivery" || run.status === "waiting_human"));
}

export function entryDeliveryKey(binding: ChatBinding, entry: ChatEntry): string | null {
  if (entry.kind !== "user" || !entry.clientMessageId) return null;
  if (entry.clientMessageId.startsWith("reuse:")) return null;
  return bindingDeliveryKey(binding, entry.clientMessageId);
}

/** Comments carry delivery only on the authenticated human projection; older receipts never guess one. */
export function commentDeliveries(comment: Pick<CommentDto, "notifications">): ChatDelivery[] {
  const out: ChatDelivery[] = [];
  for (const raw of comment.notifications ?? []) {
    if (raw.status === "skipped" || raw.status === "failed" || raw.status === "pending" && raw.phase === "checking") continue;
    const delivery = completeDelivery((raw as SheetNotification).delivery);
    if (delivery) out.push(delivery);
  }
  return out;
}
