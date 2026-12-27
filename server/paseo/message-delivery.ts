import type { PaseoClient } from "@getpaseo/client";
import type { MessageDeliveryCheck, MessageDeliveryCheckOptions } from "../domain/ports/paseo.js";

const MAX_TIMELINE_PAGES = 4;
const TIMELINE_PAGE_LIMIT = 32;

type EntryMatch = "exact" | "legacy" | "conflict" | null;

function isTimestampAtOrAfter(entryMs: number | null, minIso: string | null | undefined): boolean {
  if (!minIso) return true;
  const minMs = Date.parse(minIso);
  if (!Number.isFinite(minMs)) return true;
  return entryMs !== null && entryMs >= minMs;
}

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

export function matchDeliveryCandidate(
  candidateId: string | null | undefined,
  candidateText: string | null | undefined,
  entryTimestampMs: number | null,
  options: MessageDeliveryCheckOptions,
): EntryMatch {
  const id = typeof candidateId === "string" ? candidateId.trim() : "";
  if (!id) return null;
  const text = typeof candidateText === "string" ? candidateText.trim() : "";

  if (id === options.messageId) {
    if (!options.coordinatedMessageId) return "exact";
    const fresh = isTimestampAtOrAfter(entryTimestampMs, options.legacySinceIso ?? options.sentNotBeforeIso);
    const isFolioReminder = text.startsWith("[Folio 任务提醒]");
    const isLegacyHuman = text.startsWith("[Folio 任务等待人工]");
    const semanticOk = isFolioReminder
      ? matchesTextConstraints(text, options.expectedTextPrefixes, undefined)
      : matchesTextConstraints(
        text,
        options.expectedTextPrefixes,
        isLegacyHuman ? options.legacyPrefixAnySubstrings : undefined,
      );
    if (fresh && semanticOk) {
      return isFolioReminder ? "exact" : "legacy";
    }
    return "conflict";
  }

  if (options.legacyExactIds?.includes(id)) {
    const fresh = isTimestampAtOrAfter(entryTimestampMs, options.legacySinceIso);
    if (fresh && matchesTextConstraints(text, options.legacyExactTextPrefixes, undefined)) {
      return "legacy";
    }
    return null;
  }

  if (options.legacyPrefixes && options.legacyPrefixes.length > 0) {
    if (options.legacyPrefixes.some((prefix) => id.startsWith(prefix))) {
      const fresh = isTimestampAtOrAfter(entryTimestampMs, options.legacySinceIso);
      if (fresh && matchesTextConstraints(text, options.legacyPrefixTextPrefixes, options.legacyPrefixAnySubstrings)) {
        return "legacy";
      }
    }
  }

  return null;
}

/**
 * Verifies via public Paseo SDK (`queue.list()` + bounded `timeline.refetch()`)
 * whether a message ID (or a semantically matching legacy create-wake message)
 * is already queued or admitted on the recipient session. Distinguishes proven
 * absence (`not_found`), coordinated-ID occupancy by an unrelated event
 * (`conflict`), and incomplete/unverifiable scans (`unknown`). Never resends.
 */
export async function inspectAgentMessageDelivery(
  client: PaseoClient,
  agentId: string,
  options: MessageDeliveryCheckOptions,
): Promise<MessageDeliveryCheck> {
  const handle = client.agents.ref(agentId);
  let queueChecked = false;
  let sawConflict = false;
  try {
    const queue = await handle.queue.list();
    queueChecked = true;
    const items = Array.isArray(queue?.items) ? queue.items : [];
    for (const item of items) {
      const enqueuedMs = typeof item.enqueuedAt === "string" ? Date.parse(item.enqueuedAt) : NaN;
      const matched = matchDeliveryCandidate(
        item.id,
        item.text,
        Number.isFinite(enqueuedMs) ? enqueuedMs : null,
        options,
      );
      if (matched === "exact" || matched === "legacy") {
        return { status: "confirmed", matchedLegacy: matched === "legacy" };
      }
      if (matched === "conflict") sawConflict = true;
    }
  } catch {
    /* queueChecked remains false */
  }

  const floorIso = options.sentNotBeforeIso ?? options.legacySinceIso ?? null;
  const floorMs = floorIso ? Date.parse(floorIso) : NaN;
  const hasFloor = Number.isFinite(floorMs);

  let firstEpoch: string | null = null;
  let nextCursor: Parameters<typeof handle.timeline.refetch>[0] = {
    direction: "tail",
    limit: TIMELINE_PAGE_LIMIT,
    wholeTurns: true,
  };
  let reachedStartOfHistory = false;
  let scannedPastFloor = false;
  let oldestEntryMs: number | null = null;

  for (let pageIndex = 0; pageIndex < MAX_TIMELINE_PAGES; pageIndex += 1) {
    let page;
    try {
      page = await handle.timeline.refetch(nextCursor);
    } catch {
      return { status: "unknown" };
    }
    if (page.agentId !== agentId || !page.agent || page.agent.id !== agentId) {
      return { status: "unknown" };
    }
    if (pageIndex === 0) {
      firstEpoch = page.epoch;
      if (page.hasNewer || page.gap || page.staleCursor) {
        return { status: "unknown" };
      }
    } else if (page.gap || page.staleCursor || (firstEpoch && page.epoch !== firstEpoch)) {
      return { status: "unknown" };
    }

    for (let index = page.entries.length - 1; index >= 0; index -= 1) {
      const entry = page.entries[index];
      if (!entry) continue;
      const ts = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
      const entryMs = Number.isFinite(ts) ? ts : null;
      if (entryMs !== null && (oldestEntryMs === null || entryMs < oldestEntryMs)) {
        oldestEntryMs = entryMs;
      }
      if (entry.item.type !== "user_message") continue;
      const matched = matchDeliveryCandidate(entry.item.clientMessageId, entry.item.text, entryMs, options);
      if (matched === "exact" || matched === "legacy") {
        return { status: "confirmed", matchedLegacy: matched === "legacy" };
      }
      if (matched === "conflict") sawConflict = true;
    }

    if (!page.hasOlder) {
      reachedStartOfHistory = true;
      break;
    }
    if (hasFloor && oldestEntryMs !== null && oldestEntryMs < floorMs) {
      scannedPastFloor = true;
      break;
    }
    if (!page.startCursor) {
      break;
    }
    nextCursor = {
      direction: "before",
      cursor: page.startCursor,
      limit: TIMELINE_PAGE_LIMIT,
      wholeTurns: true,
    };
  }

  if (!queueChecked) return { status: "unknown" };
  if (sawConflict) return { status: "conflict" };
  if (!reachedStartOfHistory && !scannedPastFloor) {
    return { status: "unknown" };
  }
  return { status: "not_found" };
}
