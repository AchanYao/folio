import type { NormalizedAgent } from "@shared/dto/connection.js";
import type { ClosedTurnInspection, ClosedTurnTool, TimelineMessage } from "../domain/ports/paseo.js";
import { normalizeAgent, type RawAgentSnapshot } from "./normalize.js";

export type { TimelineMessage };

export type TimelineExcerptLimits = {
  maxPages?: number;
  maxEntries?: number;
  maxCharsPerMessage?: number;
  maxTotalChars?: number;
};

type RawItem = { type?: string; text?: string; timestamp?: string | null };

/** Keep the newest user and assistant text that fits. Tool output and reasoning never enter. */
export function conversationMessages(entries: ReadonlyArray<{ item?: RawItem; timestamp?: string | null }>): TimelineMessage[] {
  const messages: TimelineMessage[] = [];
  for (const entry of entries) {
    const item = entry.item;
    if (item?.type !== "user_message" && item?.type !== "assistant_message") continue;
    if (typeof item.text !== "string" || item.text.trim() === "") continue;
    messages.push({
      role: item.type === "user_message" ? "user" : "assistant",
      text: item.text,
      at: typeof entry.timestamp === "string" ? entry.timestamp : null,
    });
  }
  return messages;
}

export function takeConversationExcerpt(
  chronological: readonly TimelineMessage[],
  limits: TimelineExcerptLimits = {},
): { entries: TimelineMessage[]; truncated: boolean } {
  const maxEntries = clamp(limits.maxEntries, 1, 80, 40);
  const maxChars = clamp(limits.maxCharsPerMessage, 1, 1200, 1200);
  const maxTotal = clamp(limits.maxTotalChars, 1, 12_000, 12_000);
  const kept: TimelineMessage[] = [];
  let total = 0;
  let truncated = false;
  for (let index = chronological.length - 1; index >= 0; index -= 1) {
    const message = chronological[index]!;
    if (kept.length >= maxEntries) {
      truncated = true;
      break;
    }
    let text = message.text;
    if (text.length > maxChars) {
      text = text.slice(0, maxChars);
      truncated = true;
    }
    if (total + text.length > maxTotal) {
      truncated = true;
      break;
    }
    total += text.length;
    kept.push({ ...message, text });
  }
  if (kept.length < chronological.length) truncated = true;
  kept.reverse();
  return { entries: kept, truncated };
}

function clamp(value: number | undefined, min: number, max: number, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

type RawClosedTimelineItem = {
  type?: unknown;
  text?: unknown;
  status?: unknown;
  name?: unknown;
  detail?: unknown;
  mcp?: unknown;
};

type ClosedTimelinePage = {
  agentId: string;
  agent: RawAgentSnapshot | null;
  entries: ReadonlyArray<{ item?: RawClosedTimelineItem | null }>;
  hasNewer?: boolean;
  gap?: boolean;
  staleCursor?: boolean;
};

type TimelineReader = {
  refetch(request: { direction: "tail"; limit: number; wholeTurns: boolean }): Promise<ClosedTimelinePage>;
};

/** Inspect the tail of a resumable closed turn without storing transcript text. */
export async function inspectClosedTurnTail(timeline: TimelineReader, agentId: string, snapshot: NormalizedAgent): Promise<ClosedTurnInspection> {
  const page = await timeline.refetch({ direction: "tail", limit: 32, wholeTurns: true });
  const raw = page.agent;
  if (page.agentId !== agentId || !raw || raw.id !== agentId) return { kind: "retry" };
  if (raw.archivedAt) return { kind: "retry" };
  const agent = normalizeAgent(raw);
  const activeTurn = agent.activeTurn?.turnId ?? null;
  if (agent.status !== snapshot.status || agent.updatedAt !== snapshot.updatedAt
    || activeTurn !== (snapshot.activeTurn?.turnId ?? null)
    || agent.lastError !== snapshot.lastError
    || agent.resumable !== snapshot.resumable
    || agent.pendingPermissions.length !== snapshot.pendingPermissions.length
    || agent.pendingPermissions.some((permission, index) => permission.id !== snapshot.pendingPermissions[index]?.id)) {
    return { kind: "retry" };
  }
  if (page.hasNewer) return { kind: "retry" };
  if (page.gap || page.staleCursor) return { kind: "unverified", reason: "gap" };
  const entries = page.entries;
  if (entries.length === 0) return { kind: "unverified", reason: "empty" };
  let opener = -1;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entries[index]?.item?.type === "user_message") {
      opener = index;
      break;
    }
  }
  if (opener < 0) return { kind: "unverified", reason: "no_user_message" };
  const turn = entries.slice(opener);
  const runningTools: ClosedTurnTool[] = [];
  let loadingCompaction = false;
  for (const entry of turn) {
    const item = entry.item;
    if (!item) continue;
    if (item.type === "compaction" && item.status === "loading") loadingCompaction = true;
    if (item.type === "tool_call" && item.status === "running") runningTools.push(closedTurnTool(item));
  }
  if (runningTools.length > 0 || loadingCompaction) return { kind: "interrupted", runningTools, loadingCompaction };
  const last = turn.at(-1)?.item;
  if (last?.type === "error") return { kind: "finished", lastMessage: null };
  if (last?.type === "assistant_message" && typeof last.text === "string" && last.text.trim() !== "") {
    return { kind: "finished", lastMessage: last.text };
  }
  return { kind: "interrupted", runningTools: [], loadingCompaction: false };
}

function closedTurnTool(item: RawClosedTimelineItem): ClosedTurnTool {
  const detail = item.detail && typeof item.detail === "object" ? item.detail as Record<string, unknown> : {};
  const detailType = typeof detail.type === "string" && detail.type.trim() ? detail.type : "unknown";
  const text = (value: unknown) => typeof value === "string" && value.trim() !== "" ? value : null;
  let command: string | null = null;
  let target: string | null = null;
  switch (detailType) {
    case "shell": command = text(detail.command); break;
    case "read":
    case "edit":
    case "write": target = text(detail.filePath); break;
    case "fetch": target = text(detail.url); break;
    case "search": target = text(detail.query); break;
    case "worktree_setup": target = text(detail.worktreePath); break;
    case "sub_agent": target = text(detail.description); break;
    case "plain_text": target = text(detail.text) ?? text(detail.label); break;
    case "plan": target = text(detail.text); break;
    default: break;
  }
  return {
    name: text(item.name) ?? "unknown",
    detailType,
    ...(command ? { command } : {}),
    ...(target ? { target } : {}),
    ...(item.mcp != null ? { mcp: true } : {}),
  };
}
