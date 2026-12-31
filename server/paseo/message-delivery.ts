import { createHash } from "node:crypto";
import type { PaseoClient } from "@getpaseo/client";
import type {
  MessageDeliveryCheck,
  MessageDeliveryCheckOptions,
  MessageDeliveryHostAnchor,
} from "../domain/ports/paseo.js";

const MAX_TIMELINE_PAGES = 4;
const TIMELINE_PAGE_LIMIT = 32;

type EntryMatch = "exact" | "legacy" | "conflict" | null;

function matchesTextConstraints(
  text: string,
  prefixes: readonly string[] | undefined,
  anySubstrings: readonly string[] | undefined,
): boolean {
  if (prefixes && prefixes.length > 0) {
    if (!text || !prefixes.some((prefix) => text.startsWith(prefix))) return false;
  }
  if (anySubstrings && anySubstrings.length > 0) {
    if (!text || !anySubstrings.some((needle) => text.includes(needle))) return false;
  }
  return true;
}

function hashTextSha256Hex(text: string): string {
  return createHash("sha256").update(text.trim(), "utf8").digest("hex");
}

function hasPayloadMatch(text: string, expectedHash: string | null | undefined): boolean {
  if (!expectedHash) return true;
  if (!text) return false;
  return hashTextSha256Hex(text) === expectedHash;
}

export function matchDeliveryCandidate(
  candidateId: string | null | undefined,
  candidateText: string | null | undefined,
  _entryTimestampMs: number | null,
  options: MessageDeliveryCheckOptions,
): EntryMatch {
  const id = typeof candidateId === "string" ? candidateId.trim() : "";
  if (!id) return null;
  const text = typeof candidateText === "string" ? candidateText.trim() : "";

  if (id === options.messageId) {
    if (options.canonicalPayloadHash) {
      return hasPayloadMatch(text, options.canonicalPayloadHash) ? "exact" : "conflict";
    }
    if (!options.coordinatedMessageId) return "exact";
    const isFolioReminder = text.startsWith("[Folio 任务提醒]");
    const isLegacyHuman = text.startsWith("[Folio 任务等待人工]");
    const semanticOk = isFolioReminder
      ? matchesTextConstraints(text, options.expectedTextPrefixes, undefined)
      : matchesTextConstraints(
        text,
        options.expectedTextPrefixes,
        isLegacyHuman ? options.legacyPrefixAnySubstrings : undefined,
      );
    if (semanticOk) {
      return isFolioReminder ? "exact" : "legacy";
    }
    return "conflict";
  }

  if (options.legacyExactIds?.includes(id)) {
    if (matchesTextConstraints(text, options.legacyExactTextPrefixes, undefined)) {
      return "legacy";
    }
    return null;
  }

  if (options.legacyPrefixes && options.legacyPrefixes.length > 0) {
    if (options.legacyPrefixes.some((prefix) => id.startsWith(prefix))) {
      if (matchesTextConstraints(text, options.legacyPrefixTextPrefixes, options.legacyPrefixAnySubstrings)) {
        return "legacy";
      }
    }
  }

  return null;
}

type TimelinePageExtras = {
  reset?: boolean;
  retirements?: unknown[];
  sourceSeqRanges?: ReadonlyArray<{ startSeq?: number; endSeq?: number }>;
  window?: { maxSeq?: number; minSeq?: number };
};

function hasArchivedTimestamp(value: unknown): boolean {
  return value !== null && value !== undefined && String(value).trim() !== "";
}

function extractTailSeq(page: {
  endCursor?: { seq?: number } | null;
  entries?: ReadonlyArray<{ seqEnd?: number; seqStart?: number }>;
  window?: { maxSeq?: number };
}): number | null {
  if (page.window && typeof page.window.maxSeq === "number" && Number.isFinite(page.window.maxSeq)) {
    return page.window.maxSeq;
  }
  if (page.endCursor && typeof page.endCursor.seq === "number" && Number.isFinite(page.endCursor.seq)) {
    return page.endCursor.seq;
  }
  const entries = page.entries;
  if (Array.isArray(entries) && entries.length > 0) {
    const last = entries[entries.length - 1];
    if (last && typeof last.seqEnd === "number" && Number.isFinite(last.seqEnd)) {
      return last.seqEnd;
    }
    if (last && typeof last.seqStart === "number" && Number.isFinite(last.seqStart)) {
      return last.seqStart;
    }
  }
  return null;
}

/** Captures the recipient's current native tail anchor `{timelineEpoch, tailSeq}` before first send. */
export async function captureAgentHostAnchor(
  client: PaseoClient,
  agentId: string,
): Promise<MessageDeliveryHostAnchor | null> {
  try {
    const page = await client.agents.ref(agentId).timeline.refetch({
      direction: "tail",
      limit: 4,
      wholeTurns: true,
    });
    if (page.agentId !== agentId || !page.agent || page.agent.id !== agentId) return null;
    if (page.gap || page.staleCursor) return null;
    const extras = page as unknown as TimelinePageExtras;
    if (extras.reset === true) return null;
    return {
      timelineEpoch: typeof page.epoch === "string" && page.epoch ? page.epoch : null,
      tailSeq: extractTailSeq({
        endCursor: page.endCursor,
        entries: page.entries,
        window: extras.window,
      }),
    };
  } catch {
    return null;
  }
}

/**
 * Verifies delivery via public Paseo SDK (`queue.list()` + bounded `timeline.refetch()`)
 * strictly using native host identities (`item.id` / `clientMessageId`, payload hash,
 * `epoch`, and native sequence anchors). Zero wall-clock truncation or time floors.
 */
export async function inspectAgentMessageDelivery(
  client: PaseoClient,
  agentId: string,
  options: MessageDeliveryCheckOptions,
): Promise<MessageDeliveryCheck> {
  const handle = client.agents.ref(agentId);
  let queueChecked = false;
  let sawConflict = false;
  let recipientArchived = false;
  try {
    const queue = await handle.queue.list();
    queueChecked = true;
    const items = Array.isArray(queue?.items) ? queue.items : [];
    for (const item of items) {
      const matched = matchDeliveryCandidate(item.id, item.text, null, options);
      if (matched === "exact" || matched === "legacy") {
        return { status: "confirmed", matchedLegacy: matched === "legacy", source: "queue", hostAnchor: options.hostAnchor ?? null };
      }
      if (matched === "conflict") sawConflict = true;
    }
  } catch {
    /* queueChecked remains false */
  }

  const anchor = options.hostAnchor ?? null;
  let firstEpoch: string | null = null;
  let firstTailSeq: number | null = null;
  let nextCursor: Parameters<typeof handle.timeline.refetch>[0] = {
    direction: "tail",
    limit: TIMELINE_PAGE_LIMIT,
    wholeTurns: true,
  };
  let reachedStartOfHistory = false;
  let coveredAnchor = false;
  let pagesWalked = 0;

  for (let pageIndex = 0; pageIndex < MAX_TIMELINE_PAGES; pageIndex += 1) {
    let page;
    try {
      page = await handle.timeline.refetch(nextCursor);
    } catch {
      return { status: "unknown", ...(recipientArchived ? { recipientArchived } : {}) };
    }
    pagesWalked += 1;
    if (page.agentId !== agentId || !page.agent || page.agent.id !== agentId) {
      return { status: "unknown", ...(recipientArchived ? { recipientArchived } : {}) };
    }
    if (hasArchivedTimestamp((page.agent as { archivedAt?: unknown }).archivedAt)) {
      recipientArchived = true;
    }
    const extras = page as unknown as TimelinePageExtras;
    if (extras.reset === true) {
      return { status: "unknown", ...(recipientArchived ? { recipientArchived } : {}) };
    }
    if (Array.isArray(extras.retirements) && extras.retirements.length > 0) {
      return { status: "unknown", ...(recipientArchived ? { recipientArchived } : {}) };
    }
    if (pageIndex === 0) {
      firstEpoch = page.epoch ?? null;
      firstTailSeq = extractTailSeq({
        endCursor: page.endCursor,
        entries: page.entries,
        window: extras.window,
      });
      if (page.hasNewer || page.gap || page.staleCursor) {
        return { status: "unknown", ...(recipientArchived ? { recipientArchived } : {}) };
      }
      // Check epoch change against stored host anchor.
      if (anchor?.timelineEpoch && firstEpoch && firstEpoch !== anchor.timelineEpoch) {
        return {
          status: "unknown",
          hostAnchor: { timelineEpoch: firstEpoch, tailSeq: firstTailSeq },
          ...(recipientArchived ? { recipientArchived } : {}),
        };
      }
    } else if (page.gap || page.staleCursor || (firstEpoch && page.epoch !== firstEpoch)) {
      return { status: "unknown", ...(recipientArchived ? { recipientArchived } : {}) };
    }

    let pageMinSeq: number | null = null;
    if (Array.isArray(extras.sourceSeqRanges)) {
      for (const range of extras.sourceSeqRanges) {
        if (range && typeof range.startSeq === "number" && Number.isFinite(range.startSeq)) {
          if (pageMinSeq === null || range.startSeq < pageMinSeq) pageMinSeq = range.startSeq;
        }
      }
    }
    for (let index = page.entries.length - 1; index >= 0; index -= 1) {
      const entry = page.entries[index];
      if (!entry) continue;
      if (typeof entry.seqStart === "number" && Number.isFinite(entry.seqStart)) {
        if (pageMinSeq === null || entry.seqStart < pageMinSeq) pageMinSeq = entry.seqStart;
      }
      if (entry.item.type !== "user_message") continue;
      const matched = matchDeliveryCandidate(entry.item.clientMessageId, entry.item.text, null, options);
      if (matched === "exact" || matched === "legacy") {
        return {
          status: "confirmed",
          matchedLegacy: matched === "legacy",
          source: "timeline",
          hostAnchor: { timelineEpoch: firstEpoch, tailSeq: firstTailSeq },
          ...(recipientArchived ? { recipientArchived } : {}),
        };
      }
      if (matched === "conflict") sawConflict = true;
    }

    if (anchor?.tailSeq !== null && anchor?.tailSeq !== undefined && pageMinSeq !== null && pageMinSeq <= anchor.tailSeq) {
      coveredAnchor = true;
    }

    if (!page.hasOlder) {
      reachedStartOfHistory = true;
      break;
    }
    if (coveredAnchor) {
      break;
    }
    if (!page.startCursor) {
      return { status: "unknown", ...(recipientArchived ? { recipientArchived } : {}) };
    }
    nextCursor = {
      direction: "before",
      cursor: page.startCursor,
      limit: TIMELINE_PAGE_LIMIT,
      wholeTurns: true,
    };
  }

  // After multi-page walk, re-check a fresh tail page to guard against off-page rewind.
  if (pagesWalked > 1) {
    try {
      const recheck = await handle.timeline.refetch({
        direction: "tail",
        limit: 4,
        wholeTurns: true,
      });
      const recheckExtras = recheck as unknown as TimelinePageExtras;
      if (recheck.agent && hasArchivedTimestamp((recheck.agent as { archivedAt?: unknown }).archivedAt)) {
        recipientArchived = true;
      }
      const recheckTail = extractTailSeq({
        endCursor: recheck.endCursor,
        entries: recheck.entries,
        window: recheckExtras.window,
      });
      if (
        recheck.agentId !== agentId
        || !recheck.agent
        || recheck.agent.id !== agentId
        || recheck.hasNewer
        || recheck.gap
        || recheck.staleCursor
        || recheckExtras.reset === true
        || (Array.isArray(recheckExtras.retirements) && recheckExtras.retirements.length > 0)
        || (firstEpoch && recheck.epoch !== firstEpoch)
        || (firstTailSeq !== null && recheckTail !== null && recheckTail < firstTailSeq)
      ) {
        return { status: "unknown", ...(recipientArchived ? { recipientArchived } : {}) };
      }
    } catch {
      return { status: "unknown", ...(recipientArchived ? { recipientArchived } : {}) };
    }
  }

  const hostAnchor: MessageDeliveryHostAnchor = { timelineEpoch: firstEpoch, tailSeq: firstTailSeq };
  const archiveField = recipientArchived ? { recipientArchived } : {};
  if (!queueChecked) return { status: "unknown", hostAnchor, ...archiveField };
  if (sawConflict) return { status: "conflict", hostAnchor, ...archiveField };
  if (reachedStartOfHistory || coveredAnchor) {
    // Even if nothing matched within the bounded window, treat empty/window absence
    // conservatively as `absent_in_window` (never equated to proven non-admission).
    return { status: "absent_in_window", hostAnchor, ...archiveField };
  }
  return { status: "unknown", hostAnchor, ...archiveField };
}
