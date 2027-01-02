import { deriveLiveness } from "@shared/liveness.js";
import { capabilitiesForDriver } from "@shared/dto/execution-driver.js";
import { webhookConnectionSummary } from "../../drivers/webhook-config.js";
import { AGENT_LANGUAGE, explainedErrorBody } from "../../i18n.js";
import { compatWarningErrorOf } from "../../paseo/explain.js";
import type { PaseoBridge } from "../../paseo/bridge.js";
import type { AgentView, ConnectionRuntimeView } from "../../paseo/bridge-types.js";
import { relayPlace } from "../../paseo/target.js";
import type { FolioStore } from "../../store/index.js";
import { parseQueryBoolean, parseQueryId, type QueryInputMode } from "./list-projection.js";

export type ConnectionListQuery = {
  connectionId?: string;
  summary: boolean;
  includeAgents: boolean;
  includeClosedAgents: boolean;
};

export type AgentStatusCounts = {
  total: number;
  active: number;
  running: number;
  idle: number;
  initializing: number;
  error: number;
  closed: number;
  unknown: number;
};

const DEFAULT_CONNECTION_QUERY: ConnectionListQuery = {
  summary: false,
  includeAgents: true,
  includeClosedAgents: true,
};

export function parseConnectionListQuery(raw: Record<string, unknown>, mode: QueryInputMode): ConnectionListQuery {
  const connectionId = parseQueryId(raw, "connectionId");
  const summary = parseQueryBoolean(raw, "summary", mode) ?? false;
  const includeAgents = parseQueryBoolean(raw, "includeAgents", mode) ?? true;
  const includeClosedAgents = parseQueryBoolean(raw, "includeClosedAgents", mode) ?? !summary;
  return { connectionId, summary, includeAgents, includeClosedAgents };
}

function countAgentStatuses(agents: readonly AgentView[]): AgentStatusCounts {
  const counts: AgentStatusCounts = {
    total: agents.length,
    active: 0,
    running: 0,
    idle: 0,
    initializing: 0,
    error: 0,
    closed: 0,
    unknown: 0,
  };
  for (const agent of agents) {
    if (agent.status === "running") counts.running += 1;
    else if (agent.status === "idle") counts.idle += 1;
    else if (agent.status === "initializing") counts.initializing += 1;
    else if (agent.status === "error") counts.error += 1;
    else if (agent.status === "closed") counts.closed += 1;
    else counts.unknown += 1;
  }
  counts.active = counts.total - counts.closed;
  return counts;
}

/**
 * Projects connection views for Agent REST and MCP in monolingual standard
 * English without changing the human connection view contract.
 */
export function presentAgentConnections(
  bridge: PaseoBridge,
  store: FolioStore,
  query: ConnectionListQuery = DEFAULT_CONNECTION_QUERY,
): Array<ConnectionRuntimeView | Record<string, unknown>> {
  const isDefault = !query.summary && query.includeAgents && query.includeClosedAgents;
  const hosts = new Map(bridge.view().map((connection) => [connection.id, connection]));
  const driver = { driverType: "paseo" as const, capabilities: capabilitiesForDriver("paseo") };
  return store.connections.listConnections().flatMap<ConnectionRuntimeView | Record<string, unknown>>((raw) => {
    if (query.connectionId !== undefined && raw.id !== query.connectionId) return [];
    if (raw.driver_type === "webhook") return [webhookConnectionSummary(raw)];
    const connection = hosts.get(raw.id);
    if (!connection) return [];
    const place = connection.transport === "relay" ? relayPlace(raw.url, "en") : connection.place;
    const compatError = compatWarningErrorOf(connection);
    const compatWarning = compatError
      ? explainedErrorBody(compatError, AGENT_LANGUAGE).hint
      : connection.compatWarning;
    const lastError = connection.lastError
      ? explainedErrorBody(connection.lastError, AGENT_LANGUAGE)
      : null;
    const projectAgent = (agent: AgentView): AgentView => {
      const liveness = deriveLiveness({
        connection: connection.connection,
        subscription: connection.subscription,
        everObserved: true,
        agent,
        language: "en",
      });
      return {
        ...agent,
        pendingPermissions: agent.pendingPermissions.map((item) => ({
          id: item.id,
          name: item.name,
          kind: item.kind,
          title: item.title,
          description: item.description,
        })),
        label: liveness.label,
      };
    };
    if (isDefault) {
      return [{
        ...connection,
        ...driver,
        url: place,
        place,
        lastError,
        compatWarning,
        agents: connection.agents.map(projectAgent),
      }];
    }
    const agentCounts = countAgentStatuses(connection.agents);
    const filteredAgents = query.includeAgents
      ? connection.agents.filter((agent) => query.includeClosedAgents || agent.status !== "closed").map(projectAgent)
      : null;
    if (!query.summary) {
      const { agents: _agents, ...hostRest } = connection;
      void _agents;
      return [{
        ...hostRest,
        ...driver,
        url: place,
        place,
        lastError,
        compatWarning,
        agentCounts,
        ...(filteredAgents !== null ? { agents: filteredAgents } : {}),
      }];
    }
    return [{
      ...driver,
      id: connection.id,
      name: connection.name,
      transport: connection.transport,
      place,
      watchEnabled: connection.watchEnabled,
      injectFolioMcp: connection.injectFolioMcp,
      systemPromptLength: connection.systemPrompt.length,
      defaultChatCwd: connection.defaultChatCwd,
      connection: connection.connection,
      subscription: connection.subscription,
      freshness: connection.freshness,
      observedAt: connection.observedAt,
      retrying: connection.retrying,
      lastError,
      compatWarning,
      agentCounts,
      ...(filteredAgents !== null
        ? {
            agents: filteredAgents.map((agent) => ({
              id: agent.id,
              title: agent.title,
              provider: agent.provider,
              model: agent.model,
              cwd: agent.cwd,
              status: agent.status,
              execution: agent.execution,
              label: agent.label,
              requiresAttention: agent.requiresAttention,
              attentionReason: agent.attentionReason,
              pendingPermissionCount: agent.pendingPermissions.length,
              workspaceId: agent.workspaceId,
              branch: agent.branch ?? null,
              isWorktree: agent.isWorktree ?? false,
              parentAgentId: agent.parentAgentId ?? null,
              updatedAt: agent.updatedAt,
              lastError: agent.lastError,
            })),
          }
        : {}),
    }];
  });
}
