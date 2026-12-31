import type { ChatBinding, ChatCursor, ChatFrame } from "@shared/dto/stage-chat.js";
import type {
  FreeChatTimelineResponseDto,
  ManagedTaskSummaryDto,
  SubagentItemDto,
  SubagentTimelineResponseDto,
  SubagentsListResponseDto,
} from "@shared/dto/workspace-controls.js";
import { redactSensitiveText } from "../redact.js";
import type { PaseoBridge } from "./bridge.js";
import {
  isArchivedTimelineAgent,
  nonEmptyString,
  projectChatPage,
  type RawTimelinePage,
  type TimelineHandle,
} from "./chat-projection.js";
import { getDaemonAccess } from "./daemon-registry.js";
import { onConnectionRetarget, streamLiveTimeline } from "./live-timeline.js";
import { normalizeAgent } from "./normalize.js";
import { redactAgentSnapshot } from "./observation-sync.js";
import { captureDaemonControl } from "./workspace-ops.js";

/**
 * A3 / INV-5: Free agent read-only timeline explicitly permits `archivedAt != null`
 * without altering the managed task stream adapter (`paseo-stream-adapter.ts`).
 */
export async function readFreeAgentTimeline(input: {
  bridge: PaseoBridge;
  connectionId: string;
  endpointGeneration: number;
  agentId: string;
  direction: "tail" | "before" | "after";
  limit: number;
  cursor?: ChatCursor;
  managedOwnerOf: (agentId: string, labels?: Record<string, string> | null) => ManagedTaskSummaryDto | null;
}): Promise<FreeChatTimelineResponseDto> {
  const captured = input.bridge.captureChatSession(input.connectionId, input.endpointGeneration);
  if (!captured || !captured.isValid()) return { available: false, reason: "offline", entries: [] };
  const access = getDaemonAccess(captured.session);
  if (!access) return { available: false, reason: "offline", entries: [] };
  const redact = (value: string) => redactSensitiveText(value, input.bridge.knownSecrets());

  let raw: RawTimelinePage;
  try {
    raw = await access.fetchAgentTimeline(input.agentId, {
      direction: input.direction,
      ...(input.cursor ? { cursor: input.cursor } : {}),
      limit: input.limit,
      projection: "projected",
      wholeTurns: true,
    });
  } catch {
    return { available: false, reason: captured.isValid() ? "read_failed" : "offline", entries: [] };
  }
  if (!captured.isValid()) return { available: false, reason: "offline", entries: [] };
  if (!raw || typeof raw !== "object" || nonEmptyString(raw.error) !== null) {
    return { available: false, reason: "read_failed", entries: [] };
  }
  if (raw.agentId !== input.agentId || !raw.agent || raw.agent.id !== input.agentId) {
    return { available: false, reason: "agent_mismatch", entries: [] };
  }
  if (nonEmptyString(raw.epoch) === null) return { available: false, reason: "read_failed", entries: [] };

  const archived = isArchivedTimelineAgent(raw);
  const fetched = await access.fetchAgent(input.agentId).catch(() => null);
  const agent = fetched?.agent
    ? (() => {
        const normalized = redactAgentSnapshot(normalizeAgent(fetched.agent, fetched.project), input.bridge.knownSecrets());
        return { ...normalized, managedTask: input.managedOwnerOf(normalized.id, normalized.labels) };
      })()
    : null;
  const binding: ChatBinding = {
    connectionId: input.connectionId,
    endpointGeneration: input.endpointGeneration,
    agentId: input.agentId,
  };
  return {
    available: true,
    ...binding,
    ...projectChatPage(raw, redact),
    archived: archived || agent?.archivedAt != null,
    agent,
  };
}

export function openFreeAgentStream(input: {
  bridge: PaseoBridge;
  connectionId: string;
  endpointGeneration: number;
  agentId: string;
  after?: ChatCursor;
  signal: AbortSignal;
  isConnectionCurrent: () => boolean;
}): AsyncIterable<ChatFrame> & { canEmit?: () => boolean } {
  const binding: ChatBinding = {
    connectionId: input.connectionId,
    endpointGeneration: input.endpointGeneration,
    agentId: input.agentId,
  };
  const closed = (reason: string): AsyncIterable<ChatFrame> => ({
    async *[Symbol.asyncIterator]() {
      yield { ...binding, recoveryVersion: 1, type: "closed", reason } as ChatFrame;
    },
  });
  if (!input.isConnectionCurrent()) return closed("endpoint_changed");
  const cached = input.bridge.cachedAgent(input.connectionId, input.agentId);
  if (nonEmptyString(cached?.archivedAt) !== null) return closed("archived");

  const opened = input.bridge.openAgentTimeline(input.connectionId, input.agentId, input.endpointGeneration);
  if (!opened.timeline || !opened.isValid()) return closed("offline");
  const redact = (value: string) => redactSensitiveText(value, input.bridge.knownSecrets());
  const timeline = opened.timeline as unknown as TimelineHandle;
  return streamLiveTimeline({
    binding,
    timeline,
    isValid: () => {
      if (!input.isConnectionCurrent() || !opened.isValid()) return false;
      const current = input.bridge.cachedAgent(input.connectionId, input.agentId);
      return nonEmptyString(current?.archivedAt) === null;
    },
    invalidReason: () => {
      if (!input.isConnectionCurrent()) return "endpoint_changed";
      const current = input.bridge.cachedAgent(input.connectionId, input.agentId);
      if (nonEmptyString(current?.archivedAt) !== null) return "archived";
      return "offline";
    },
    isCurrentRun: () => true,
    signal: input.signal,
    after: input.after,
    redact,
    onConnectionSignal: (listener) => {
      const offRetarget = onConnectionRetarget(input.connectionId, listener);
      const offState = input.bridge.onWorkflowConnectionState((cid) => {
        if (cid === input.connectionId) listener();
      });
      return () => {
        offRetarget();
        offState();
      };
    },
  });
}

export async function listTargetAgentSubagents(input: {
  bridge: PaseoBridge;
  connectionId: string;
  endpointGeneration: number;
  agentId: string;
}): Promise<SubagentsListResponseDto> {
  const session = captureDaemonControl(input.bridge, input.connectionId, input.endpointGeneration);
  const subagents: SubagentItemDto[] = [];
  const seen = new Set<string>();

  // 1. Fleet-tree Paseo child agents (matching parentAgentId === agentId)
  for (const agent of input.bridge.cachedAgents(input.connectionId)) {
    if (agent.parentAgentId !== input.agentId) continue;
    seen.add(agent.id);
    subagents.push({
      id: agent.id,
      source: "fleet",
      parentAgentId: input.agentId,
      parentSubagentId: null,
      provider: agent.provider,
      model: agent.model,
      title: agent.title ? session.redact(agent.title) : null,
      description: null,
      status: agent.status,
      createdAt: null,
      updatedAt: agent.updatedAt,
      cwd: agent.cwd ? session.redact(agent.cwd) : null,
      workspaceId: agent.workspaceId,
    });
  }

  // 2. Provider subagents when supported by host
  const features = session.access.getServerInfoFeatures();
  let providerSupported = features.providerSubagents;
  if (providerSupported) {
    try {
      const payload = await session.access.listProviderSubagents(input.agentId, { includeArchived: true });
      for (const item of payload.subagents ?? []) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        subagents.push({
          id: item.id,
          source: "provider",
          parentAgentId: item.parentAgentId,
          parentSubagentId: item.parentSubagentId ?? null,
          provider: item.provider,
          model: null,
          title: item.title ? session.redact(item.title) : null,
          description: item.description ? session.redact(item.description) : null,
          status: item.status,
          createdAt: item.createdAt ?? null,
          updatedAt: item.updatedAt ?? null,
          cwd: item.cwd ? session.redact(item.cwd) : null,
          workspaceId: null,
        });
      }
    } catch {
      providerSupported = false;
    }
  }
  return { subagents, providerSupported };
}

export async function readTargetSubagentTimeline(input: {
  bridge: PaseoBridge;
  connectionId: string;
  endpointGeneration: number;
  parentAgentId: string;
  subagentId: string;
  limit?: number;
}): Promise<SubagentTimelineResponseDto> {
  const session = captureDaemonControl(input.bridge, input.connectionId, input.endpointGeneration);
  const limit = Math.min(64, Math.max(1, input.limit ?? 32));
  const fleetChild = input.bridge
    .cachedAgents(input.connectionId)
    .find((agent) => agent.id === input.subagentId && agent.parentAgentId === input.parentAgentId);
  if (fleetChild) {
    const raw = await session.access.fetchAgentTimeline(input.subagentId, {
      direction: "tail",
      limit,
      projection: "projected",
      wholeTurns: true,
    });
    const page = projectChatPage(raw, session.redact);
    return {
      subagentId: input.subagentId,
      source: "fleet",
      entries: page.entries.map((entry) => ({
        seq: entry.seq,
        kind: entry.kind,
        text: entry.text,
        timestamp: entry.timestamp,
      })),
      hasOlder: page.hasOlder,
    };
  }
  const raw = await session.access.fetchProviderSubagentTimeline(input.parentAgentId, input.subagentId, {
    direction: "tail",
    limit,
  });
  if (raw.error) {
    return {
      subagentId: input.subagentId,
      source: "provider",
      entries: [],
      hasOlder: false,
    };
  }
  // B3: Protocol returns `rows` (not `entries`) on `agent.provider_subagents.timeline.get.response`.
  const rows = Array.isArray(raw.rows) ? raw.rows : [];
  const normalizedPage: RawTimelinePage = {
    ...(raw as unknown as RawTimelinePage),
    entries: rows as unknown as RawTimelinePage["entries"],
  };
  const page = projectChatPage(normalizedPage, session.redact);
  return {
    subagentId: input.subagentId,
    source: "provider",
    entries: page.entries.map((entry) => ({
      seq: entry.seq,
      kind: entry.kind,
      text: entry.text,
      timestamp: entry.timestamp,
    })),
    hasOlder: page.hasOlder,
  };
}
