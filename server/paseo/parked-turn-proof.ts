import type { PaseoClient } from "@getpaseo/client";
import type { NormalizedAgent } from "@shared/dto/connection.js";
import type { ParkedTurnHumanMessages } from "../domain/ports/paseo.js";
import { normalizeAgent, type RawAgentSnapshot } from "./normalize.js";

const MAX_PARKED_TURN_PAGES = 4;
const PARKED_TURN_PAGE_LIMIT = 32;

type PageExtras = {
  reset?: boolean;
  retirements?: unknown[];
};

type PageRetirement = { retireFromSeq: number; seq: number };

function readPageRetirements(value: unknown): PageRetirement[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return null;
  const retirements: PageRetirement[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const record = item as Record<string, unknown>;
    const retireFromSeq = record.retireFromSeq;
    const seq = record.seq;
    if (
      typeof retireFromSeq !== "number" || !Number.isSafeInteger(retireFromSeq) || retireFromSeq < 0
      || typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0
    ) return null;
    retirements.push({ retireFromSeq, seq });
  }
  return retirements;
}

function matchesSnapshot(raw: RawAgentSnapshot, snapshot: NormalizedAgent): boolean {
  const agent = normalizeAgent(raw);
  const activeTurn = agent.activeTurn?.turnId ?? null;
  return agent.status === snapshot.status
    && agent.updatedAt === snapshot.updatedAt
    && activeTurn === (snapshot.activeTurn?.turnId ?? null)
    && agent.pendingPermissions.length === snapshot.pendingPermissions.length
    && agent.pendingPermissions.every((permission, index) => permission.id === snapshot.pendingPermissions[index]?.id);
}

function providerBoundary(entries: ReadonlyArray<{ seqStart: number; item: { type: string } }>, floor: number): number {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.seqStart <= floor) break;
    if (entry.item.type === "provider_switch") return entry.seqStart;
  }
  return floor;
}

/**
 * Reads all provable human `user_message` clientMessageIds inside the single
 * validated turn matching `snapshot`. Returns null whenever the snapshot,
 * turn boundary, epoch, or retirement state cannot be proven.
 */
export async function readParkedTurnHumanMessages(
  client: PaseoClient,
  agentId: string,
  snapshot: NormalizedAgent,
): Promise<ParkedTurnHumanMessages | null> {
  const handle = client.agents.ref(agentId);
  const tail = await handle.timeline.refetch({ direction: "tail", limit: PARKED_TURN_PAGE_LIMIT, wholeTurns: true });
  const raw = tail.agent;
  const tailExtras = tail as unknown as PageExtras;
  const tailRetirements = readPageRetirements(tailExtras.retirements);
  if (
    tail.agentId !== agentId
    || raw?.id !== agentId
    || raw.archivedAt
    || tail.error != null
    || tail.hasNewer
    || tail.gap
    || tail.staleCursor
    || tailExtras.reset === true
    || tailRetirements === null
  ) {
    return null;
  }
  const retirements: PageRetirement[] = [...tailRetirements];
  const normalizedRaw = raw as RawAgentSnapshot;
  if (!matchesSnapshot(normalizedRaw, snapshot)) return null;
  const agent = normalizeAgent(normalizedRaw);
  const activeSegment = tail.activeSegmentStartSeq ?? 0;
  let segmentBoundary = providerBoundary(tail.entries, activeSegment);
  let turnId = agent.activeTurn?.turnId ?? null;
  if (!turnId && (agent.status === "error" || agent.status === "idle")) {
    for (let index = tail.entries.length - 1; index >= 0; index -= 1) {
      const entry = tail.entries[index]!;
      if (entry.seqStart <= segmentBoundary) break;
      if (entry.turnId) turnId ??= entry.turnId;
      if (entry.item.type !== "user_message") continue;
      if (!entry.turnId || entry.turnId !== turnId) return null;
      break;
    }
  }
  if (!turnId) return null;

  const epoch = tail.epoch;
  if (!epoch) return null;
  const segments: Array<typeof tail.entries> = [tail.entries];
  let first = tail.entries[0];
  let hasOlder = Boolean(tail.hasOlder);
  let startCursor = tail.startCursor ?? null;

  const needsEarlier = () => hasOlder && (!first || (first.seqStart > segmentBoundary && (!first.turnId || first.turnId === turnId)));
  for (let walked = 1; walked < MAX_PARKED_TURN_PAGES && needsEarlier(); walked += 1) {
    if (!startCursor) return null;
    const prev = await handle.timeline.refetch({
      direction: "before",
      cursor: startCursor,
      limit: PARKED_TURN_PAGE_LIMIT,
      wholeTurns: true,
    });
    const prevExtras = prev as unknown as PageExtras;
    const prevRetirements = readPageRetirements(prevExtras.retirements);
    if (
      prev.agentId !== agentId
      || prev.agent?.id !== agentId
      || prev.agent.archivedAt
      || !matchesSnapshot(prev.agent as RawAgentSnapshot, snapshot)
      || prev.error != null
      || (prev.activeSegmentStartSeq ?? 0) !== activeSegment
      || prev.gap
      || prev.staleCursor
      || prevExtras.reset === true
      || prevRetirements === null
      || (prev.epoch ?? null) !== epoch
    ) {
      return null;
    }
    retirements.push(...prevRetirements);
    if (prev.entries.length > 0) {
      segmentBoundary = providerBoundary(prev.entries, segmentBoundary);
      segments.unshift(prev.entries);
      first = prev.entries[0];
    }
    hasOlder = Boolean(prev.hasOlder);
    startCursor = prev.startCursor ?? null;
  }

  // Boundary cut off before we saw the turn start; stay inconclusive.
  if (needsEarlier()) return null;

  const turnEntries = segments.flat().filter((entry) => entry.seqStart > segmentBoundary && entry.turnId === turnId);
  const opener = turnEntries[0];
  if (!opener || opener.item.type !== "user_message") return null;
  let turnStart = Number.POSITIVE_INFINITY;
  let turnEnd = Number.NEGATIVE_INFINITY;
  for (const entry of turnEntries) {
    if (
      typeof entry.seqStart !== "number" || !Number.isSafeInteger(entry.seqStart) || entry.seqStart < 0
      || typeof entry.seqEnd !== "number" || !Number.isSafeInteger(entry.seqEnd) || entry.seqEnd < entry.seqStart
    ) return null;
    turnStart = Math.min(turnStart, entry.seqStart);
    turnEnd = Math.max(turnEnd, entry.seqEnd);
  }
  if (retirements.some((retirement) => retirement.retireFromSeq <= turnEnd && retirement.seq > turnStart)) return null;

  const openerMessageId = typeof opener.item.clientMessageId === "string" && opener.item.clientMessageId.trim()
    ? opener.item.clientMessageId.trim()
    : null;
  const humanMessageIds: string[] = [];
  for (const entry of turnEntries) {
    if (entry.item.type !== "user_message") continue;
    const id = typeof entry.item.clientMessageId === "string" ? entry.item.clientMessageId.trim() : "";
    if (id) humanMessageIds.push(id);
  }
  return { turnId, openerMessageId, humanMessageIds };
}
