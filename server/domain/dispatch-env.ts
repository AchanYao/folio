import {
  FOLIO_SOURCE_AGENT_HEADER,
  FOLIO_SOURCE_SERVER_HEADER,
  normalizeSourceHeader,
} from "@shared/dto/common.js";
import { readDispatchConfig, type DispatchConfig } from "../dispatch-settings.js";
import type { DispatchModelCandidate, ModelCandidate } from "@shared/dto/connection.js";
import type { StageEnvGap } from "../stage-env.js";
import type { FolioStore } from "../store/index.js";
import { BUILTIN_DISPATCH_PROMPT } from "@shared/dispatch-prompt.js";
import type { SetupTaskPaseoPort } from "./ports/paseo.js";
import { resolveServerId } from "./ports/paseo-helpers.js";
import { resolveTaskEnv, type ResolvedTaskEnv } from "./task-env.js";

export type DispatchSourceHeaders = {
  serverId?: string;
  agentId?: string;
};

export type DispatchEnvPaseoPort = SetupTaskPaseoPort & {
  liveServerId?(connectionId: string): string | null;
  cachedAgent?(connectionId: string, agentId: string): { id: string } | null;
};

export type ResolvedDispatch = {
  config: DispatchConfig;
  env: ResolvedTaskEnv;
  gaps: StageEnvGap[];
};

export function extractDispatchSourceHeaders(header: (name: string) => string | undefined): DispatchSourceHeaders | undefined {
  const serverId = normalizeSourceHeader(header(FOLIO_SOURCE_SERVER_HEADER));
  const agentId = normalizeSourceHeader(header(FOLIO_SOURCE_AGENT_HEADER));
  if (!serverId && !agentId) return undefined;
  return {
    ...(serverId ? { serverId } : {}),
    ...(agentId ? { agentId } : {}),
  };
}

/**
 * Resolve an optional soft-affinity source connection purely from local store
 * and in-memory live state (never performs remote RPC or rejects bad hints).
 */
export function resolveDispatchSourceConnectionId(
  store: FolioStore,
  bridge: DispatchEnvPaseoPort,
  source: DispatchSourceHeaders | undefined,
): string | null {
  if (!source) return null;
  const serverId = normalizeSourceHeader(source.serverId);
  const agentId = normalizeSourceHeader(source.agentId);
  if (!serverId && !agentId) return null;
  const connections = store.connections.listPaseoConnections();
  if (serverId) {
    const matched = connections.filter((conn) => {
      const stored = resolveServerId(conn);
      const live = bridge.liveServerId?.(conn.id)?.trim() || null;
      if (stored !== null && stored !== serverId) return false;
      if (live !== null && live !== serverId) return false;
      return stored === serverId || live === serverId;
    });
    if (matched.length > 0) {
      const liveMatched = matched.filter((conn) => bridge.isLive(conn.id));
      return liveMatched.length === 1 ? liveMatched[0]!.id : null;
    }
  }
  if (!agentId) return null;
  const liveConnections = connections.filter((conn) => bridge.isLive(conn.id));
  if (liveConnections.length === 0) return null;
  const liveIds = new Set(liveConnections.map((conn) => conn.id));
  const cachedHits = liveConnections.filter((conn) => bridge.cachedAgent?.(conn.id, agentId) != null);
  if (cachedHits.length === 1) return cachedHits[0]!.id;
  if (cachedHits.length >= 2) return null;
  const observedLive = [...new Set(store.connections.listObservedAgentConnectionIds(agentId))].filter((id) => liveIds.has(id));
  return observedLive.length === 1 ? observedLive[0]! : null;
}

export async function resolveDispatchEnv(
  store: FolioStore,
  bridge: DispatchEnvPaseoPort,
  options?: { source?: DispatchSourceHeaders },
): Promise<ResolvedDispatch> {
  const config = readDispatchConfig(store);
  const project = store.tasks.getDefaultProject();
  const connections = store.connections.listPaseoConnections();
  let requestedConnectionId: string | undefined = config.connectionId ?? undefined;
  let selected: DispatchModelCandidate[] = config.modelCandidates;
  if (config.connectionId) {
    selected = config.modelCandidates.filter((candidate) => !candidate.connectionId || candidate.connectionId === config.connectionId);
  } else if (config.modelCandidates.some((candidate) => candidate.connectionId)) {
    const pinned = [...new Set(config.modelCandidates.flatMap((candidate) => candidate.connectionId ? [candidate.connectionId] : []))];
    const chosen = pinned.find((id) => connections.some((item) => item.id === id) && bridge.isLive(id))
      ?? pinned.find((id) => connections.some((item) => item.id === id));
    if (chosen) {
      requestedConnectionId = chosen;
      selected = config.modelCandidates.filter((candidate) => !candidate.connectionId || candidate.connectionId === chosen);
    } else {
      requestedConnectionId = undefined;
      selected = config.modelCandidates.filter((candidate) => !candidate.connectionId);
    }
  }
  const preferredConnectionId = requestedConnectionId ? null : resolveDispatchSourceConnectionId(store, bridge, options?.source);
  const explicitModels: ModelCandidate[] = selected.map((candidate) => ({
    provider: candidate.provider,
    modeId: candidate.modeId ?? null,
    thinkingOptionId: candidate.thinkingOptionId ?? null,
  }));
  const env = await resolveTaskEnv(store, bridge, project, {
    ...(requestedConnectionId ? { connectionId: requestedConnectionId } : {}),
    ...(config.cwd.trim() ? { cwd: config.cwd } : {}),
    ...(explicitModels.length > 0 ? { modelCandidates: explicitModels } : {}),
    ...(preferredConnectionId ? { preferredConnectionId } : {}),
  });
  const gaps: StageEnvGap[] = [];
  if (!env.connectionId) gaps.push("connection");
  if (!env.cwd) gaps.push("cwd");
  if (env.candidates.length === 0) gaps.push("model");
  return { config, env, gaps };
}

export function dispatchPromptOf(config: DispatchConfig): string {
  return config.promptTemplate.trim() || BUILTIN_DISPATCH_PROMPT;
}

export const DISPATCH_AUTO_ENV_KIND = "dispatch_auto_env";
const DISPATCH_AUTO_ENV_PREFIX = "已自动解析分发目录：";

export type DispatchAutoEnvBinding = {
  connectionId: string;
  endpointGeneration: number;
  cwd: string;
};

export function dispatchAutoEnvActivityId(stageId: string): string {
  return `act_dispatch_env_${stageId}`;
}

export function recordDispatchAutoEnv(
  store: FolioStore,
  taskId: string,
  stageId: string,
  binding: DispatchAutoEnvBinding,
  createdAt: string,
): void {
  store.collaboration.insertActivity({
    id: dispatchAutoEnvActivityId(stageId),
    task_id: taskId,
    actor_type: "system",
    actor_name: "Folio",
    kind: DISPATCH_AUTO_ENV_KIND,
    body: `${DISPATCH_AUTO_ENV_PREFIX}${JSON.stringify(binding)}`,
    created_at: createdAt,
  });
}

export function readDispatchAutoEnv(store: FolioStore, taskId: string, stageId: string): DispatchAutoEnvBinding | null {
  const id = dispatchAutoEnvActivityId(stageId);
  const row = store.collaboration.listActivity(taskId).find((item) => item.id === id && item.kind === DISPATCH_AUTO_ENV_KIND);
  if (!row || !row.body.startsWith(DISPATCH_AUTO_ENV_PREFIX)) return null;
  try {
    const parsed = JSON.parse(row.body.slice(DISPATCH_AUTO_ENV_PREFIX.length)) as Partial<DispatchAutoEnvBinding>;
    if (typeof parsed.connectionId !== "string" || typeof parsed.endpointGeneration !== "number" || typeof parsed.cwd !== "string") return null;
    return { connectionId: parsed.connectionId, endpointGeneration: parsed.endpointGeneration, cwd: parsed.cwd };
  } catch {
    return null;
  }
}