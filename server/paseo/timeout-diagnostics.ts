import type {
  StageTimeoutDiagnosticResponseDto,
  StageTimeoutDiagnosticSnippetDto,
  StageTimeoutDiagnosticToolCallDto,
} from "@shared/stage-timeout.js";
import type { TimeoutDiagnosticTimelineProjection } from "../domain/ports/paseo.js";
import { redactSensitiveText } from "../redact.js";
import { normalizeAgent, type RawAgentSnapshot } from "./normalize.js";

export type TimeoutDiagnosticLiveSessionHandle = {
  session: { readTimeoutDiagnosticTimeline?(agentId: string): Promise<TimeoutDiagnosticTimelineProjection | null> };
  epoch: number;
  watchGen: number;
  endpointGeneration: number;
};

export type { TimeoutDiagnosticTimelineProjection };

export const MAX_TIMEOUT_DIAGNOSTIC_TOOL_CALLS = 8;
export const MAX_TIMEOUT_DIAGNOSTIC_ASSISTANT_SNIPPETS = 2;
export const MAX_TIMEOUT_DIAGNOSTIC_TEXT_CHARS = 240;

export type RawTimeoutDiagnosticTimelineItem = {
  type?: unknown;
  text?: unknown;
  status?: unknown;
  name?: unknown;
  detail?: unknown;
  mcp?: unknown;
  startedAt?: unknown;
  timestamp?: unknown;
};

export type TimeoutDiagnosticTimelinePage = {
  agentId: string;
  agent: RawAgentSnapshot | null;
  entries: ReadonlyArray<{ item?: RawTimeoutDiagnosticTimelineItem | null; timestamp?: string | null }>;
};

export type TimeoutDiagnosticTimelineReader = {
  refetch(request: { direction: "tail"; limit: number; wholeTurns: boolean }): Promise<TimeoutDiagnosticTimelinePage>;
};

function clipSafeText(value: string, secrets: readonly string[]): string {
  const safe = redactSensitiveText(value, secrets).replace(/\s+/g, " ").trim();
  if (safe.length <= MAX_TIMEOUT_DIAGNOSTIC_TEXT_CHARS) return safe;
  return `${safe.slice(0, MAX_TIMEOUT_DIAGNOSTIC_TEXT_CHARS - 1)}…`;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function extractToolSummary(item: RawTimeoutDiagnosticTimelineItem): { kind: string; summary: string } {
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
 * Extracts raw, unclipped timeline tail metadata without touching secrets.
 * Keeps only up to 8 tool calls and 2 assistant progress entries; never
 * includes user messages or raw stdout/output. Callers MUST redact with
 * knownSecrets() BEFORE collapsing whitespace or clipping to 240 chars.
 */
export function extractRawTimeoutDiagnosticTimeline(
  entries: ReadonlyArray<{ item?: RawTimeoutDiagnosticTimelineItem | null; timestamp?: string | null }>,
): { toolCalls: StageTimeoutDiagnosticToolCallDto[]; assistantSnippets: StageTimeoutDiagnosticSnippetDto[] } {
  const toolCalls: StageTimeoutDiagnosticToolCallDto[] = [];
  const assistantSnippets: StageTimeoutDiagnosticSnippetDto[] = [];

  for (const entry of entries) {
    const item = entry.item;
    if (!item || typeof item !== "object") continue;
    const at = nonEmptyString(entry.timestamp) ?? nonEmptyString(item.startedAt) ?? nonEmptyString(item.timestamp);

    if (item.type === "tool_call") {
      const { kind, summary } = extractToolSummary(item);
      toolCalls.push({
        kind,
        name: nonEmptyString(item.name) ?? "unknown",
        status: nonEmptyString(item.status) ?? "unknown",
        startedAt: at,
        summary,
      });
      continue;
    }

    if (item.type === "assistant_message" && typeof item.text === "string" && item.text.trim() !== "") {
      assistantSnippets.push({
        text: item.text,
        at,
      });
    }
  }

  return {
    toolCalls: toolCalls.slice(-MAX_TIMEOUT_DIAGNOSTIC_TOOL_CALLS),
    assistantSnippets: assistantSnippets.slice(-MAX_TIMEOUT_DIAGNOSTIC_ASSISTANT_SNIPPETS),
  };
}

/**
 * Pure projection of a Paseo agent timeline tail for inline timeout diagnostics.
 * Redacts with the provided secrets BEFORE collapsing whitespace and clipping
 * to 240 characters; keeps only up to 8 tool calls and 2 assistant snippets.
 */
export function projectTimeoutDiagnosticTimeline(
  entries: ReadonlyArray<{ item?: RawTimeoutDiagnosticTimelineItem | null; timestamp?: string | null }>,
  secrets: readonly string[],
): { toolCalls: StageTimeoutDiagnosticToolCallDto[]; assistantSnippets: StageTimeoutDiagnosticSnippetDto[] } {
  const raw = extractRawTimeoutDiagnosticTimeline(entries);
  return {
    toolCalls: raw.toolCalls.map((call) => ({
      kind: clipSafeText(call.kind, secrets),
      name: clipSafeText(call.name, secrets),
      status: clipSafeText(call.status, secrets),
      startedAt: call.startedAt,
      summary: call.summary ? clipSafeText(call.summary, secrets) : "",
    })),
    assistantSnippets: raw.assistantSnippets.map((snippet) => ({
      text: clipSafeText(snippet.text, secrets),
      at: snippet.at,
    })),
  };
}

export async function readTimelineForTimeoutDiagnostic(
  timeline: TimeoutDiagnosticTimelineReader,
  agentId: string,
): Promise<TimeoutDiagnosticTimelineProjection | null> {
  const page = await timeline.refetch({ direction: "tail", limit: 64, wholeTurns: true });
  if (page.agentId !== agentId || !page.agent || page.agent.id !== agentId) return null;
  const agent = normalizeAgent(page.agent);
  const raw = extractRawTimeoutDiagnosticTimeline(page.entries);
  return {
    agent,
    toolCalls: raw.toolCalls,
    assistantSnippets: raw.assistantSnippets,
  };
}

function isSameLiveHandle(before: TimeoutDiagnosticLiveSessionHandle, after: TimeoutDiagnosticLiveSessionHandle | null): boolean {
  return Boolean(
    after
    && after.session === before.session
    && after.epoch === before.epoch
    && after.watchGen === before.watchGen
    && after.endpointGeneration === before.endpointGeneration,
  );
}

export async function readLiveTimeoutDiagnosticSnapshot(input: {
  agentId: string;
  activeRunningSince: string;
  now: Date;
  expectedEndpointGeneration: number;
  getLiveHandle: () => TimeoutDiagnosticLiveSessionHandle | null;
  knownSecrets: () => readonly string[];
}): Promise<StageTimeoutDiagnosticResponseDto> {
  const before = input.getLiveHandle();
  if (!before || before.endpointGeneration !== input.expectedEndpointGeneration) {
    return { available: false, reason: "connection_offline", diagnostic: null };
  }
  if (typeof before.session.readTimeoutDiagnosticTimeline !== "function") {
    return { available: false, reason: "unsupported", diagnostic: null };
  }
  let projection: TimeoutDiagnosticTimelineProjection | null;
  try {
    projection = await before.session.readTimeoutDiagnosticTimeline(input.agentId);
  } catch {
    return { available: false, reason: "unavailable", diagnostic: null };
  }
  if (!projection || !isSameLiveHandle(before, input.getLiveHandle())) {
    return { available: false, reason: "unavailable", diagnostic: null };
  }
  const secrets = input.knownSecrets();
  const activeMs = Date.parse(input.activeRunningSince);
  const elapsedSeconds = Number.isFinite(activeMs)
    ? Math.max(0, Math.floor((input.now.getTime() - activeMs) / 1000))
    : null;
  return {
    available: true,
    reason: null,
    diagnostic: {
      capturedAt: input.now.toISOString(),
      agentStatus: projection.agent.status,
      activeTurnId: projection.agent.activeTurn?.turnId ?? null,
      activeTurnStartedAt: projection.agent.activeTurn?.startedAt ?? null,
      elapsedSeconds,
      agentUpdatedAt: projection.agent.updatedAt ?? null,
      pendingPermissionCount: projection.agent.pendingPermissions.length,
      toolCalls: projection.toolCalls.slice(-MAX_TIMEOUT_DIAGNOSTIC_TOOL_CALLS).map((call) => ({
        kind: clipSafeText(call.kind, secrets),
        name: clipSafeText(call.name, secrets),
        status: clipSafeText(call.status, secrets),
        startedAt: call.startedAt,
        summary: clipSafeText(call.summary, secrets),
      })),
      assistantSnippets: projection.assistantSnippets.slice(-MAX_TIMEOUT_DIAGNOSTIC_ASSISTANT_SNIPPETS).map((snippet) => ({
        text: clipSafeText(snippet.text, secrets),
        at: snippet.at,
      })),
    },
  };
}
