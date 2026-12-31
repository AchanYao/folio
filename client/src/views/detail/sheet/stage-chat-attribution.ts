import { parseStageChatMessageRunId, type ChatBinding, type ChatEntry } from "@shared/dto/stage-chat";
import { entryCoverage, type ChatSeqSpan } from "./stage-chat-timeline";
import { bindingDeliveryKey, commentDeliveries, entryDeliveryKey, sameBinding, type SheetRun } from "./stage-chat-types";
import type { CommentDto } from "@shared/dto/collaboration";

export type AttributionRun = {
  id: string;
  binding: ChatBinding;
  spawnNonce: string | null;
  externalSession?: boolean;
  startedAt: string;
};

export type RunProof =
  | { kind: "run"; runId: string; proof: "delivery-target" | "native-window" }
  | { kind: "late-target"; runId: string; windowRunId: string | null }
  | { kind: "unproven"; reason: "unknown-origin" | "anchor-missing" | "external-session" | "no-window" };

export type SessionAttribution = {
  bySeq: Map<number, RunProof>;
  anchors: Map<string, number>;
  missingAnchorRunIds: string[];
};

type Window = { runId: string; start: number | null; end: number | null; proven: boolean };

export function reuseAnchorClientId(runId: string, spawnNonce: string): string {
  return `reuse:${runId}:${spawnNonce}`;
}

export function parseReuseClientId(clientMessageId?: string): { runId: string; nonce: string } | null {
  if (!clientMessageId?.startsWith("reuse:")) return null;
  const parts = clientMessageId.split(":");
  if (parts.length < 3 || !parts[1] || !parts[2]) return null;
  return { runId: parts[1], nonce: parts.slice(2).join(":") };
}

export function parseFolioChatClientId(clientMessageId?: string): { runId: string; kind: "direct" | "comment"; commentId: string | null } | null {
  const runId = parseStageChatMessageRunId(clientMessageId);
  if (!runId || !clientMessageId) return null;
  const prefix = `folio-chat:${runId}:`;
  if (!clientMessageId.startsWith(prefix)) return null;
  const tail = clientMessageId.slice(prefix.length);
  if (!tail) return null;
  if (tail.startsWith("comment:")) {
    const commentId = tail.slice("comment:".length);
    return commentId ? { runId, kind: "comment", commentId } : null;
  }
  return { runId, kind: "direct", commentId: null };
}

export function isReuseAnchorEntry(entry: ChatEntry): boolean {
  return entry.kind === "user" && parseReuseClientId(entry.clientMessageId) !== null;
}

/** Runs that belong to the same session copy, ordered deterministically (ordering only, never boundary evidence). */
export function sessionRuns(runs: readonly SheetRun[], binding: ChatBinding): SheetRun[] {
  return runs
    .filter((run) => sameBinding(runBindingOf(run), binding))
    .slice()
    .sort((left, right) => left.startedAt.localeCompare(right.startedAt) || left.id.localeCompare(right.id));
}

function runBindingOf(run: SheetRun): ChatBinding | null {
  if (!run.connectionId || !run.paseoAgentId) return null;
  if (typeof run.paseoEndpointGeneration !== "number" || !Number.isFinite(run.paseoEndpointGeneration)) return null;
  return { connectionId: run.connectionId, endpointGeneration: run.paseoEndpointGeneration, agentId: run.paseoAgentId };
}

export function attributionRuns(runs: readonly SheetRun[]): AttributionRun[] {
  const out: AttributionRun[] = [];
  for (const run of runs) {
    const binding = runBindingOf(run);
    if (!binding) continue;
    out.push({ id: run.id, binding, spawnNonce: run.spawnNonce, externalSession: run.externalSession, startedAt: run.startedAt });
  }
  return out;
}

function findWindow(span: ChatSeqSpan, windows: readonly Window[]): Window | null {
  for (const window of windows) {
    if (window.start === null || window.end === null) continue;
    if (span.start >= window.start && span.start < window.end) return window;
  }
  return null;
}

/**
 * C10 attribution: native `reuse:<runId>:<spawnNonce>` windows and verified folio-chat
 * targets only — never wall-clock timestamps or message text.
 */
export function attributeSessionEntries({
  entries,
  runs,
  binding,
}: {
  entries: readonly ChatEntry[];
  runs: readonly AttributionRun[];
  binding: ChatBinding;
}): SessionAttribution {
  const ordered = runs
    .filter((run) => sameBinding(run.binding, binding))
    .slice()
    .sort((left, right) => left.startedAt.localeCompare(right.startedAt) || left.id.localeCompare(right.id));
  const runIds = new Set(ordered.map((run) => run.id));
  const anchors = new Map<string, number>();
  const missingAnchorRunIds: string[] = [];
  ordered.forEach((run, index) => {
    const needsAnchor = index > 0 || Boolean(run.externalSession);
    if (!needsAnchor) return;
    if (!run.spawnNonce) {
      if (index > 0) missingAnchorRunIds.push(run.id);
      return;
    }
    const anchorId = reuseAnchorClientId(run.id, run.spawnNonce);
    const hit = entries.find((entry) => entry.kind === "user" && entry.clientMessageId === anchorId);
    if (hit) anchors.set(run.id, hit.seq);
    else if (index > 0) missingAnchorRunIds.push(run.id);
  });
  const windows: Window[] = ordered.map((run, index) => {
    let start: number | null;
    if (index === 0) {
      const anchor = anchors.get(run.id);
      start = run.externalSession ? anchor ?? null : 0;
    } else {
      start = anchors.get(run.id) ?? null;
    }
    let end: number | null;
    if (index + 1 < ordered.length) {
      end = anchors.get(ordered[index + 1]!.id) ?? null;
    } else {
      end = Number.POSITIVE_INFINITY;
    }
    return { runId: run.id, start, end, proven: start !== null && end !== null };
  });
  const lateTurnIds = new Set<string>();
  const bySeq = new Map<number, RunProof>();
  for (const entry of entries) {
    if (entry.kind === "user") {
      const chat = parseFolioChatClientId(entry.clientMessageId);
      if (chat) {
        const target = ordered.find((run) => run.id === chat.runId);
        if (target && sameBinding(target.binding, binding)) {
          const window = findWindow(entryCoverage(entry), windows);
          if (window && window.proven && window.runId !== chat.runId) {
            bySeq.set(entry.seq, { kind: "late-target", runId: chat.runId, windowRunId: window.runId });
            if (entry.turnId) lateTurnIds.add(entry.turnId);
          } else {
            bySeq.set(entry.seq, { kind: "run", runId: chat.runId, proof: "delivery-target" });
          }
        } else {
          bySeq.set(entry.seq, { kind: "unproven", reason: "unknown-origin" });
        }
        continue;
      }
      if (runIds.size === 0) {
        bySeq.set(entry.seq, { kind: "unproven", reason: "no-window" });
        continue;
      }
    }
    const window = findWindow(entryCoverage(entry), windows);
    if (window && window.proven) {
      bySeq.set(entry.seq, { kind: "run", runId: window.runId, proof: "native-window" });
      continue;
    }
    let reason: Extract<RunProof, { kind: "unproven" }>["reason"] = "no-window";
    if (ordered.length > 0) {
      const first = windows[0]!;
      if (first.start === null) reason = "external-session";
      else if (missingAnchorRunIds.length > 0) reason = "anchor-missing";
    }
    bySeq.set(entry.seq, { kind: "unproven", reason });
  }
  // A reply that shares the turn of a late-delivered message cannot be proven to belong to a stage.
  for (const entry of entries) {
    if (entry.kind === "user" || !entry.turnId || !lateTurnIds.has(entry.turnId)) continue;
    bySeq.set(entry.seq, { kind: "unproven", reason: "unknown-origin" });
  }
  return { bySeq, anchors, missingAnchorRunIds };
}

export type CommentRouteLink = {
  commentId: string;
  deliveryKeys: string[];
  chatSeq: number | null;
};

/**
 * Exact 4-tuple route merge between delivered Folio comments and session entries.
 * Receipts without a delivery never participate.
 */
export function linkCommentRoutes(
  comments: readonly Pick<CommentDto, "id" | "notifications">[],
  entries: readonly ChatEntry[],
  binding: ChatBinding,
): { links: CommentRouteLink[]; linkedCommentIds: Set<string>; hiddenChatSeqs: Set<number> } {
  const chatKeys = new Map<string, number>();
  for (const entry of entries) {
    const key = entryDeliveryKey(binding, entry);
    if (key && !chatKeys.has(key)) chatKeys.set(key, entry.seq);
  }
  const links: CommentRouteLink[] = [];
  const linkedCommentIds = new Set<string>();
  const hiddenChatSeqs = new Set<number>();
  for (const comment of comments) {
    const deliveries = commentDeliveries(comment);
    if (deliveries.length === 0) continue;
    const keys = deliveries.map((delivery) => (sameBinding(delivery, binding) ? bindingDeliveryKey(binding, delivery.messageId) : ""));
    const matchedSeq = keys.map((key) => (key ? chatKeys.get(key) ?? null : null)).find((seq) => seq !== null) ?? null;
    if (matchedSeq !== null) hiddenChatSeqs.add(matchedSeq);
    links.push({ commentId: comment.id, deliveryKeys: keys.filter(Boolean), chatSeq: matchedSeq });
    linkedCommentIds.add(comment.id);
  }
  return { links, linkedCommentIds, hiddenChatSeqs };
}

export function routeRunIdForComment(comment: Pick<CommentDto, "notifications">, binding?: ChatBinding | null): string | null {
  for (const delivery of commentDeliveries(comment)) {
    if (binding && !sameBinding(delivery, binding)) continue;
    const parsed = parseFolioChatClientId(delivery.messageId);
    if (parsed) return parsed.runId;
  }
  return null;
}

export function dependsOnDeliveryKey(binding: ChatBinding, entry: ChatEntry): string | null {
  return entryDeliveryKey(binding, entry);
}
