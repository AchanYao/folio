import type { AgentUsageDto, NormalizedAgent } from "@shared/dto/connection.js";
import type { SettledTurnIdentity, SettledTurnUsageProof } from "../domain/ports/paseo.js";
import { normalizeAgent, type RawAgentSnapshot } from "./normalize.js";

type TailPage = {
  agentId: string;
  agent: RawAgentSnapshot | null;
  entries: ReadonlyArray<{ turnId?: string; seqStart: number; seqEnd: number; item: { type?: unknown; clientMessageId?: unknown } }>;
  hasNewer?: boolean;
  hasOlder?: boolean;
  gap?: boolean;
  staleCursor?: boolean;
  error?: string | null;
  retirements?: ReadonlyArray<{ seq: number; retireFromSeq: number }>;
  activeSegmentStartSeq?: number;
};

type TailReader = {
  refetch(request: { direction: "tail"; limit: number; wholeTurns: boolean }): Promise<TailPage>;
};

const usageFields = ["inputTokens", "cachedInputTokens", "outputTokens", "totalCostUsd",
  "contextWindowUsedTokens", "contextWindowMaxTokens"] as const satisfies readonly (keyof AgentUsageDto)[];

function matchesSnapshot(agent: NormalizedAgent, seen: NormalizedAgent): boolean {
  return agent.status === seen.status && agent.updatedAt === seen.updatedAt && agent.lastError === seen.lastError
    && (agent.activeTurn?.turnId ?? null) === (seen.activeTurn?.turnId ?? null)
    && (agent.usageScopeKey ?? null) === (seen.usageScopeKey ?? null)
    && (seen.lastUserMessageAt === undefined || agent.lastUserMessageAt === seen.lastUserMessageAt)
    && (agent.nextTurnPending ?? false) === (seen.nextTurnPending ?? false)
    && agent.pendingPermissions.length === seen.pendingPermissions.length
    && agent.pendingPermissions.every((permission, index) => {
      const expected = seen.pendingPermissions[index]!;
      return permission.id === expected.id && permission.name === expected.name && permission.kind === expected.kind
        && permission.title === expected.title && permission.description === expected.description;
    })
    && usageFields.every((field) => (agent.lastUsage?.[field] ?? null) === (seen.lastUsage?.[field] ?? null));
}

/** Match the candidate to the agent projection of a complete, exclusive tail. */
export async function verifySettledTurnUsage(
  timeline: TailReader, agentId: string, snapshot: NormalizedAgent, identity: SettledTurnIdentity,
): Promise<SettledTurnUsageProof> {
  if (snapshot.id !== agentId) return { kind: "inconclusive" };
  if (snapshot.archivedAt || snapshot.nextTurnPending) return { kind: "invalidated" };
  if (snapshot.status === "idle" || snapshot.status === "closed") {
    if (snapshot.activeTurn) return { kind: "invalidated" };
  } else if (snapshot.status === "running" && identity.kind === "turn") {
    if (snapshot.activeTurn?.turnId !== identity.turnId) return { kind: "invalidated" };
  } else return { kind: "inconclusive" };

  const page = await timeline.refetch({ direction: "tail", limit: 32, wholeTurns: true });
  if (page.agentId !== agentId || page.agent?.id !== agentId) return { kind: "inconclusive" };
  if (page.agent.archivedAt) return { kind: "invalidated" };
  if (page.hasNewer || page.gap || page.staleCursor || page.error != null) return { kind: "inconclusive" };
  // The daemon builds the timeline and agent projection separately. A tail
  // must never be used to attest counters from a different snapshot.
  if (!matchesSnapshot(normalizeAgent(page.agent), snapshot)) return { kind: "inconclusive" };

  const { entries, retirements, activeSegmentStartSeq } = page;
  const last = entries.at(-1);
  const tailTurnId = last?.turnId;
  if (!last || !tailTurnId || (activeSegmentStartSeq ?? 0) > last.seqStart
    || retirements?.some(({ retireFromSeq, seq }) => retireFromSeq <= last.seqEnd && last.seqEnd < seq)) return { kind: "inconclusive" };

  let start: number;
  if (identity.kind === "single_initial_turn") {
    if (page.hasOlder !== false || retirements?.length || (activeSegmentStartSeq ?? 0) !== 0) return { kind: "inconclusive" };
    start = entries.findIndex((entry) => entry.item.type === "user_message");
    const opener = entries[start];
    if (!opener?.turnId) return { kind: "inconclusive" };
    if (opener.turnId !== tailTurnId) return { kind: "invalidated" };
    for (let index = start + 1; index < entries.length; index++) {
      if (entries[index]!.item.type === "user_message") return { kind: "inconclusive" };
    }
  } else {
    if (identity.kind === "turn" && identity.turnId !== tailTurnId) return { kind: "invalidated" };
    if (identity.kind === "reuse_message" && identity.previousTurnId === tailTurnId) return { kind: "invalidated" };
    start = entries.findIndex((entry) => entry.turnId === tailTurnId);
    if (identity.kind === "reuse_message") {
      const opener = entries[start]!.item;
      if (opener.type !== "user_message" || typeof opener.clientMessageId !== "string") return { kind: "inconclusive" };
      if (opener.clientMessageId !== identity.messageId) return { kind: "invalidated" };
    }
  }

  for (let index = start; index < entries.length; index++) {
    if (entries[index]!.turnId !== tailTurnId) return { kind: "inconclusive" };
  }
  return { kind: "verified" };
}
