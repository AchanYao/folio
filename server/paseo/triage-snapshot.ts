import type {
  TriageAssistantSnippet,
  TriageDiagnosticSnapshot,
  TriageTimelineProjection,
  TriageToolCallSummary,
} from "../domain/ports/paseo.js";
import { redactSensitiveText } from "../redact.js";
import { normalizeAgent, type RawAgentSnapshot } from "./normalize.js";

export type TriageLiveSessionHandle = {
  session: { readTriageTimeline?(agentId: string): Promise<TriageTimelineProjection | null> };
  epoch: number;
  watchGen: number;
  endpointGeneration: number;
};

export type {
  TriageAssistantSnippet,
  TriageDiagnosticSnapshot,
  TriageTimelineProjection,
  TriageToolCallSummary,
};

export const MAX_TRIAGE_TOOL_CALLS = 8;
export const MAX_TRIAGE_ASSISTANT_SNIPPETS = 2;
export const MAX_TRIAGE_TEXT_CHARS = 240;

export type RawTriageTimelineItem = {
  type?: unknown;
  text?: unknown;
  status?: unknown;
  name?: unknown;
  detail?: unknown;
  mcp?: unknown;
  startedAt?: unknown;
  timestamp?: unknown;
};

export type TriageTimelinePage = {
  agentId: string;
  agent: RawAgentSnapshot | null;
  entries: ReadonlyArray<{ item?: RawTriageTimelineItem | null; timestamp?: string | null }>;
};

export type TriageTimelineReader = {
  refetch(request: { direction: "tail"; limit: number; wholeTurns: boolean }): Promise<TriageTimelinePage>;
};

function clipSafeText(value: string, secrets: readonly string[]): string {
  const safe = redactSensitiveText(value, secrets).replace(/\s+/g, " ").trim();
  if (safe.length <= MAX_TRIAGE_TEXT_CHARS) return safe;
  return `${safe.slice(0, MAX_TRIAGE_TEXT_CHARS - 1)}…`;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function extractToolSummary(item: RawTriageTimelineItem): { kind: string; summary: string } {
  const detail = item.detail && typeof item.detail === "object" ? (item.detail as Record<string, unknown>) : {};
  const detailType = nonEmptyString(detail.type);
  const mcp = item.mcp && typeof item.mcp === "object" ? (item.mcp as Record<string, unknown>) : null;
  const mcpServer = nonEmptyString(mcp?.server);
  const mcpTool = nonEmptyString(mcp?.tool);
  const kind = detailType ?? (mcp ? "mcp" : "tool");

  let rawSummary = "";
  switch (detailType) {
    case "shell":
      rawSummary = nonEmptyString(detail.command) ?? "";
      break;
    case "read":
    case "edit":
    case "write":
      rawSummary = nonEmptyString(detail.filePath) ?? "";
      break;
    case "fetch":
      rawSummary = nonEmptyString(detail.url) ?? "";
      break;
    case "search":
      rawSummary = nonEmptyString(detail.query) ?? "";
      break;
    case "worktree_setup":
      rawSummary = nonEmptyString(detail.worktreePath) ?? "";
      break;
    case "sub_agent":
      rawSummary = nonEmptyString(detail.description) ?? "";
      break;
    case "plain_text":
      rawSummary = nonEmptyString(detail.label) ?? nonEmptyString(detail.text) ?? "";
      break;
    case "plan":
      rawSummary = nonEmptyString(detail.text) ?? "";
      break;
    default:
      if (mcpServer && mcpTool) rawSummary = `${mcpServer}/${mcpTool}`;
      else if (mcpTool) rawSummary = mcpTool;
      break;
  }
  return { kind, summary: rawSummary };
}

/**
 * Pure projection of a Paseo agent timeline tail for timeout triage.
 * Keeps only bounded metadata for up to 8 tool calls and 2 assistant progress
 * snippets; never includes user messages, raw stdout/output, or secrets.
 */
export function projectTriageTimeline(
  entries: ReadonlyArray<{ item?: RawTriageTimelineItem | null; timestamp?: string | null }>,
  secrets: readonly string[],
): { toolCalls: TriageToolCallSummary[]; assistantSnippets: TriageAssistantSnippet[] } {
  const toolCalls: TriageToolCallSummary[] = [];
  const assistantSnippets: TriageAssistantSnippet[] = [];

  for (const entry of entries) {
    const item = entry.item;
    if (!item || typeof item !== "object") continue;
    const at = nonEmptyString(entry.timestamp) ?? nonEmptyString(item.startedAt) ?? nonEmptyString(item.timestamp);

    if (item.type === "tool_call") {
      const { kind, summary } = extractToolSummary(item);
      const name = clipSafeText(nonEmptyString(item.name) ?? "unknown", secrets);
      const status = clipSafeText(nonEmptyString(item.status) ?? "unknown", secrets);
      toolCalls.push({
        kind: clipSafeText(kind, secrets),
        name,
        status,
        startedAt: at,
        summary: summary ? clipSafeText(summary, secrets) : "",
      });
      continue;
    }

    if (item.type === "assistant_message" && typeof item.text === "string" && item.text.trim() !== "") {
      assistantSnippets.push({
        text: clipSafeText(item.text, secrets),
        at,
      });
    }
  }

  return {
    toolCalls: toolCalls.slice(-MAX_TRIAGE_TOOL_CALLS),
    assistantSnippets: assistantSnippets.slice(-MAX_TRIAGE_ASSISTANT_SNIPPETS),
  };
}

export async function readTimelineForTriage(
  timeline: TriageTimelineReader,
  agentId: string,
): Promise<TriageTimelineProjection | null> {
  const page = await timeline.refetch({ direction: "tail", limit: 64, wholeTurns: true });
  if (page.agentId !== agentId || !page.agent || page.agent.id !== agentId) return null;
  const agent = normalizeAgent(page.agent);
  const projected = projectTriageTimeline(page.entries, []);
  return {
    agent,
    toolCalls: projected.toolCalls,
    assistantSnippets: projected.assistantSnippets,
  };
}

function isSameLiveHandle(before: TriageLiveSessionHandle, after: TriageLiveSessionHandle | null): boolean {
  return Boolean(
    after
    && after.session === before.session
    && after.epoch === before.epoch
    && after.watchGen === before.watchGen
    && after.endpointGeneration === before.endpointGeneration,
  );
}

export async function readLiveTriageDiagnosticSnapshot(input: {
  agentId: string;
  runStartedAt: string;
  now: Date;
  expectedEndpointGeneration: number;
  getLiveHandle: () => TriageLiveSessionHandle | null;
  knownSecrets: () => readonly string[];
}): Promise<TriageDiagnosticSnapshot | null> {
  const before = input.getLiveHandle();
  if (!before || before.endpointGeneration !== input.expectedEndpointGeneration) return null;
  if (typeof before.session.readTriageTimeline !== "function") return null;
  let projection: TriageTimelineProjection | null;
  try {
    projection = await before.session.readTriageTimeline(input.agentId);
  } catch {
    return null;
  }
  if (!projection || !isSameLiveHandle(before, input.getLiveHandle())) return null;
  const secrets = input.knownSecrets();
  const startedMs = Date.parse(input.runStartedAt);
  const elapsedSeconds = Number.isFinite(startedMs)
    ? Math.max(0, Math.floor((input.now.getTime() - startedMs) / 1000))
    : null;
  return {
    status: projection.agent.status,
    activeTurnId: projection.agent.activeTurn?.turnId ?? null,
    activeTurnStartedAt: projection.agent.activeTurn?.startedAt ?? null,
    elapsedSeconds,
    agentUpdatedAt: projection.agent.updatedAt ?? null,
    pendingPermissionCount: projection.agent.pendingPermissions.length,
    toolCalls: projection.toolCalls.slice(-MAX_TRIAGE_TOOL_CALLS).map((call) => ({
      kind: clipSafeText(call.kind, secrets),
      name: clipSafeText(call.name, secrets),
      status: clipSafeText(call.status, secrets),
      startedAt: call.startedAt,
      summary: clipSafeText(call.summary, secrets),
    })),
    assistantSnippets: projection.assistantSnippets.slice(-MAX_TRIAGE_ASSISTANT_SNIPPETS).map((snippet) => ({
      text: clipSafeText(snippet.text, secrets),
      at: snippet.at,
    })),
  };
}
