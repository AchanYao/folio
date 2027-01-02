import type { NormalizedAgent } from "@shared/dto/connection.js";
import { normalizeSourceHeader } from "@shared/dto/common.js";
import type { SessionWatchTargetInput } from "@shared/dto/session-watches.js";
import { httpError } from "../errors.js";
import type { FolioStore } from "../store/index.js";
import type { SessionWatchPaseoPort } from "./ports/paseo.js";
import { classifyAgentEligibility } from "./session-watch-messages.js";

export type TargetSourceHeaders = {
  agentId?: string;
  serverId?: string;
};

export type ResolvedTargetSelector = {
  paseoAgentId: string;
  serverId?: string;
  connectionId?: string;
  fromEnvHeaders: boolean;
};

export type VerifiedLiveTarget = {
  connectionId: string;
  endpointGeneration: number;
  serverId: string;
  paseoAgentId: string;
  agent: NormalizedAgent;
  archivedGuardGen: number;
};

const MAX_ID_LEN = 200;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function cleanTargetValue(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw httpError(400, "bad_field", "field.wrong_type", { label });
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_ID_LEN || hasControlChar(trimmed)) {
    throw httpError(400, "bad_field", "field.required", { label });
  }
  return trimmed;
}

/**
 * Resolves the target ordinary session selector per INV-3:
 * - If ANY explicit target field (`paseoAgentId`, `serverId`, `connectionId`) is
 *   provided, env headers are completely ignored and `paseoAgentId` is required.
 * - Only when ALL three explicit target fields are omitted do we read
 *   `x-folio-source-agent-id` (and optional `x-folio-source-server-id`).
 */
export function resolveTargetSelector(
  explicit: SessionWatchTargetInput,
  headers?: TargetSourceHeaders,
  options?: { allowMissingForOfflineDelete?: boolean },
): ResolvedTargetSelector | null {
  const hasExplicitAgent = explicit.paseoAgentId !== undefined;
  const hasExplicitServer = explicit.serverId !== undefined;
  const hasExplicitConn = explicit.connectionId !== undefined;
  const hasAnyExplicit = hasExplicitAgent || hasExplicitServer || hasExplicitConn;

  if (hasAnyExplicit) {
    if (!hasExplicitAgent) {
      throw httpError(400, "bad_field", "field.required", { label: "paseoAgentId" });
    }
    const paseoAgentId = cleanTargetValue(explicit.paseoAgentId, "paseoAgentId");
    const serverId = hasExplicitServer ? cleanTargetValue(explicit.serverId, "serverId") : undefined;
    const connectionId = hasExplicitConn ? cleanTargetValue(explicit.connectionId, "connectionId") : undefined;
    return { paseoAgentId, serverId, connectionId, fromEnvHeaders: false };
  }

  const headerAgent = normalizeSourceHeader(headers?.agentId);
  const headerServer = normalizeSourceHeader(headers?.serverId);
  if (headers?.agentId !== undefined && !headerAgent) {
    throw httpError(400, "bad_field", "field.wrong_type", { label: "x-folio-source-agent-id" });
  }
  if (headers?.serverId !== undefined && !headerServer) {
    throw httpError(400, "bad_field", "field.wrong_type", { label: "x-folio-source-server-id" });
  }
  if (!headerAgent) {
    if (options?.allowMissingForOfflineDelete) return null;
    throw httpError(400, "bad_field", "agent.session_identity_unverified");
  }
  return {
    paseoAgentId: headerAgent,
    ...(headerServer ? { serverId: headerServer } : {}),
    fromEnvHeaders: true,
  };
}

/**
 * Online verification & disambiguation of a target interactive Paseo session.
 * Never falls back to default hosts, focus, aliases, or fuzzy matching.
 */
export async function verifyAndResolveLiveTarget(
  store: FolioStore,
  bridge: Pick<SessionWatchPaseoPort, "isLive" | "liveServerId" | "inspectLive" | "cachedAgent">,
  selector: ResolvedTargetSelector,
  nowIso: string,
): Promise<VerifiedLiveTarget> {
  const allConnections = store.connections.listPaseoConnections();
  let candidates = allConnections;
  if (selector.connectionId) {
    const conn = allConnections.find((item) => item.id === selector.connectionId);
    if (!conn) {
      throw httpError(403, "session_watch_ineligible", "agent.session_watch_target_not_found");
    }
    candidates = [conn];
  } else if (selector.serverId) {
    candidates = allConnections.filter((item) => {
      const liveSid = bridge.liveServerId(item.id)?.trim() ?? "";
      const storedSid = item.server_id?.trim() ?? "";
      if (liveSid) return liveSid === selector.serverId;
      if (storedSid) return storedSid === selector.serverId;
      return true;
    });
    if (candidates.length === 0) {
      throw httpError(403, "session_watch_ineligible", "agent.session_watch_target_not_found");
    }
  }

  let offlineUnexcluded = 0;
  const hits: VerifiedLiveTarget[] = [];
  let sawEndpointChanged = false;
  let sawIneligible: "archived" | "ineligible" | null = null;

  for (const conn of candidates) {
    if (!bridge.isLive(conn.id)) {
      offlineUnexcluded += 1;
      continue;
    }
    const initialServerId = bridge.liveServerId(conn.id)?.trim() ?? "";
    if (!initialServerId) {
      offlineUnexcluded += 1;
      continue;
    }
    if (selector.serverId && initialServerId !== selector.serverId) {
      if (selector.connectionId) {
        sawEndpointChanged = true;
      }
      continue;
    }
    if (conn.server_id && conn.server_id.trim() !== initialServerId) {
      sawEndpointChanged = true;
      continue;
    }

    // Pre-capture recipient_archived guard generation BEFORE awaiting inspectLive (prevents alias A archive vs alias B stale active race).
    const preArchivedGen = store.sessionWatches.handoffs.getRecipientArchivedGen(initialServerId, selector.paseoAgentId);

    let agent: NormalizedAgent | null;
    try {
      agent = await bridge.inspectLive(conn.id, selector.paseoAgentId);
    } catch {
      offlineUnexcluded += 1;
      continue;
    }
    const liveServerAfter = bridge.liveServerId(conn.id)?.trim() ?? "";
    if (!liveServerAfter) {
      offlineUnexcluded += 1;
      continue;
    }
    if (liveServerAfter !== initialServerId) {
      sawEndpointChanged = true;
      continue;
    }
    const freshConn = store.connections.getConnection(conn.id);
    if (!freshConn || freshConn.endpoint_generation !== conn.endpoint_generation || (freshConn.server_id && freshConn.server_id.trim() !== liveServerAfter)) {
      sawEndpointChanged = true;
      continue;
    }

    if (!agent || agent.id !== selector.paseoAgentId) continue;

    // Confirmed archived -> atomically bump recipient_archived guard across all aliases/tokens/sources.
    if (agent.archivedAt !== null && agent.archivedAt !== undefined && String(agent.archivedAt).trim() !== "") {
      store.transaction(() => {
        store.sessionWatches.archiveRecipientGuard(liveServerAfter, agent!.id, nowIso);
      });
      sawIneligible = "archived";
      continue;
    }

    const boundHere = store.sessionWatches.isAgentBoundToStageRun(conn.id, agent.id);
    const boundAcrossAliases = store.sessionWatches.isAgentStageBoundAcrossAliases(liveServerAfter, agent.id);
    const eligibility = classifyAgentEligibility(agent, selector.paseoAgentId, boundHere || boundAcrossAliases);
    if (eligibility !== "eligible") {
      sawIneligible = eligibility === "archived" ? "archived" : "ineligible";
      continue;
    }

    const cached = bridge.cachedAgent(conn.id, agent.id);
    if (cached && cached.archivedAt !== null && cached.archivedAt !== undefined && String(cached.archivedAt).trim() !== "") {
      store.transaction(() => {
        store.sessionWatches.archiveRecipientGuard(liveServerAfter, agent!.id, nowIso);
      });
      sawIneligible = "archived";
      continue;
    }

    const archivedGenNow = store.sessionWatches.handoffs.getRecipientArchivedGen(liveServerAfter, agent.id);
    if (archivedGenNow !== preArchivedGen) {
      sawIneligible = "archived";
      continue;
    }

    hits.push({
      connectionId: freshConn.id,
      endpointGeneration: freshConn.endpoint_generation,
      serverId: liveServerAfter,
      paseoAgentId: agent.id,
      agent,
      archivedGuardGen: preArchivedGen,
    });
  }

  // Confirmed archived on any alias immediately blocks stale active hits from sibling aliases.
  if (sawIneligible === "archived") {
    throw httpError(403, "session_watch_ineligible", "agent.session_watch_ineligible");
  }
  if (hits.some((hit) => store.sessionWatches.handoffs.getRecipientArchivedGen(hit.serverId, hit.paseoAgentId) !== hit.archivedGuardGen)) {
    throw httpError(403, "session_watch_ineligible", "agent.session_watch_ineligible");
  }
  if (hits.length > 1) {
    throw httpError(409, "conflict", "agent.session_watch_ambiguous_target");
  }
  if (hits.length === 1) {
    return hits[0]!;
  }
  if (sawIneligible !== null) {
    throw httpError(403, "session_watch_ineligible", "agent.session_watch_ineligible");
  }
  if (sawEndpointChanged) {
    throw httpError(409, "endpoint_changed", "agent.session_watch_endpoint_changed");
  }
  if (offlineUnexcluded > 0) {
    throw httpError(503, "paseo_unreachable", "agent.session_watch_host_offline");
  }
  throw httpError(403, "session_watch_ineligible", "agent.session_watch_target_not_found");
}
