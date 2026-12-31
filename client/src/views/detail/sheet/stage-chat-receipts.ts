import type { CommentDto, CommentNotification } from "@shared/dto/collaboration";
import type { ChatBinding, ChatDelivery } from "@shared/dto/stage-chat";
import { chatDeliveryKey, stageChatSubmissionRef } from "@shared/dto/stage-chat";
import type { ReconcileOutcome } from "./stage-chat-api";
import { parseFolioChatClientId } from "./stage-chat-attribution";
import {
  bindingDeliveryKey, completeDelivery, runBinding, sameBinding, type SheetRun,
} from "./stage-chat-types";
import type { SheetLocalItem } from "./sheet-types";

export type ReconcileRecord = { outcome: ReconcileOutcome; delivery: ChatDelivery | null; requested: ChatDelivery };

export function deliveryBinding(delivery: ChatDelivery): ChatBinding {
  return { connectionId: delivery.connectionId, endpointGeneration: delivery.endpointGeneration, agentId: delivery.agentId };
}

export function createClientMessageId(): string {
  const source = globalThis.crypto;
  if (source && typeof source.randomUUID === "function") return source.randomUUID();
  const bytes = new Uint8Array(16);
  if (source && typeof source.getRandomValues === "function") source.getRandomValues(bytes);
  else for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"));
  return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex.slice(6, 8).join("")}-${hex.slice(8, 10).join("")}-${hex.slice(10).join("")}`;
}

export function submissionReceipt(
  input: { submissionId: string; runId: string; text: string },
  binding: ChatBinding,
): SheetLocalItem {
  const messageId = stageChatSubmissionRef(input.runId, input.submissionId);
  return {
    key: `local:${messageId}`, messageId, clientMessageId: input.submissionId, text: input.text,
    at: new Date().toISOString(), runId: input.runId, binding, state: "unknown", source: "chat",
    reason: "unconfirmed", reconcile: null,
  };
}

export function reconcileKey(runId: string | null, messageId: string): string {
  return runId ? `${runId}:${messageId}` : "";
}

/**
 * Local receipts plus comment receipts that still carry an incomplete delivery.
 * Unresolved or reconciled receipts survive active-run and binding switches; fresh drafts stay with their run.
 */
export function buildVisibleLocalItems({
  localItems, reconcileByKey, activeRunId, comments, runs, knownDeliveryKeys,
}: {
  localItems: readonly SheetLocalItem[];
  reconcileByKey: Record<string, ReconcileRecord>;
  activeRunId: string | null;
  comments: readonly CommentDto[];
  runs: readonly SheetRun[];
  knownDeliveryKeys: ReadonlySet<string>;
}): SheetLocalItem[] {
  const out: SheetLocalItem[] = [];
  const seen = new Set<string>();
  const persisted = new Map<string, CommentNotification>();
  for (const comment of comments) for (const receipt of comment.notifications ?? []) {
    const delivery = completeDelivery(receipt.delivery);
    if (delivery) persisted.set(chatDeliveryKey(delivery), receipt);
  }
  const push = (item: SheetLocalItem) => {
    if (seen.has(item.key)) return;
    if (knownDeliveryKeys.has(bindingDeliveryKey(item.binding, item.messageId))) return;
    seen.add(item.key);
    out.push(item);
  };
  for (const item of localItems) {
    const reconcile = item.runId ? reconcileByKey[reconcileKey(item.runId, item.messageId)]?.outcome ?? item.reconcile : item.reconcile;
    let state = item.state;
    if (reconcile === "confirmed_timeline") state = "confirmed_timeline";
    else if (reconcile === "confirmed_queued") state = "confirmed_queued";
    if (reconcile === "not_sent") continue;
    if (item.runId !== activeRunId && state !== "unknown" && state !== "confirmed_queued" && state !== "confirmed_timeline") continue;
    const persistedReceipt = persisted.get(bindingDeliveryKey(item.binding, item.messageId));
    // Once the checked POST has a Folio card, do not show a separate local row. Keep the lock until the receipt settles.
    if (!persistedReceipt) push({ ...item, state, reconcile });
    else if (persistedReceipt.status === "pending" && state === "unknown") push({ ...item, source: "comment", state, reconcile });
  }
  for (const comment of comments) {
    for (const raw of comment.notifications ?? []) {
      if (raw.status !== "unknown") continue;
      const delivery = completeDelivery(raw.delivery);
      if (!delivery) continue;
      const parsed = parseFolioChatClientId(delivery.messageId);
      const runId = parsed?.runId ?? runs.find((run) => sameBinding(runBinding(run), delivery) && run.taskStageId === raw.stageId)?.id ?? null;
      const reconcile = runId ? reconcileByKey[reconcileKey(runId, delivery.messageId)]?.outcome ?? null : null;
      if (reconcile === "not_sent") continue;
      const state: SheetLocalItem["state"] = reconcile === "confirmed_timeline"
        ? "confirmed_timeline"
        : reconcile === "confirmed_queued" ? "confirmed_queued" : "unknown";
      push({
        key: `comment:${comment.id}:${delivery.messageId}`,
        messageId: delivery.messageId,
        clientMessageId: delivery.messageId,
        text: comment.body,
        at: comment.createdAt,
        runId,
        binding: { connectionId: delivery.connectionId, endpointGeneration: delivery.endpointGeneration, agentId: delivery.agentId },
        state,
        source: "comment",
        reason: "unconfirmed",
        reconcile,
      });
    }
  }
  return out;
}

/** Confirmed/read-only lookup results keyed by the exact shared 4-tuple delivery key. */
export function buildReconciledReceipts(reconcileByKey: Record<string, ReconcileRecord>): Map<string, ReconcileOutcome | null> {
  const map = new Map<string, ReconcileOutcome | null>();
  for (const record of Object.values(reconcileByKey)) {
    if (record.delivery) map.set(chatDeliveryKey(record.delivery), record.outcome);
    const requestedKey = chatDeliveryKey(record.requested);
    if (!record.delivery || chatDeliveryKey(record.delivery) !== requestedKey) map.set(requestedKey, record.outcome);
  }
  return map;
}
