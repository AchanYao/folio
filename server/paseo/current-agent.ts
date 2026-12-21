import { isUnreconciledRun } from "../store/stage-runs.js";
import type { ConnectionPhase, SubscriptionPhase } from "@shared/liveness.js";
import { classifyExecution } from "@shared/liveness.js";
import type { NormalizedAgent } from "@shared/dto/connection.js";
import type { TaskCurrentAgentDto, TaskCurrentAgentState } from "@shared/dto/task.js";
import type { FolioStore } from "../store/index.js";
import type { StageRunListSummary } from "../store/task-list-queries.js";
import type { TaskRow } from "../store/tasks.js";
import type { ConnectionRow } from "../store/connections.js";

import { redactSensitiveText } from "../redact.js";
import { resolveServerId } from "./current-workspace.js";
import { sameEndpoint } from "../domain/ports/paseo-helpers.js";
import { buildPaseoAgentUrl } from "./web-url.js";

const HIDDEN_TASK_STATUS: Record<string, true> = { done: true, closed: true };
const HIDDEN_WORKFLOW: Record<string, true> = {
  completed: true, closed: true, failed: true, idle: true, waiting_slot: true, waiting_dependencies: true, waiting_timer: true,
};
const OPEN_AGENT_RUN: Record<string, true> = { starting: true, running: true, awaiting_delivery: true };
const STOPPED_EXECUTION: Record<string, true> = { idle: true, finished_turn: true, error: true, closed: true };

type BoundAgentObservation = {
  connection: ConnectionPhase;
  subscription: SubscriptionPhase;
  snapshotReady: boolean;
  endpointMatched: boolean;
  liveAgent: NormalizedAgent | null;
};

export function resolveListedCurrentAgents(
  store: FolioStore,
  tasks: TaskRow[],
  input: {
    observe: (connectionId: string, agentId: string, endpointGeneration: number) => BoundAgentObservation;
    webBaseUrl: string;
    secrets: readonly string[];
  },
  currentRuns?: ReadonlyMap<string, StageRunListSummary>,
): Map<string, TaskCurrentAgentDto | null> {
  const runs = currentRuns ?? store.runs.listStageRunListSummaries(
    tasks
      .filter((task) => !HIDDEN_TASK_STATUS[task.status] && !HIDDEN_WORKFLOW[task.workflow_state] && task.current_run_id != null)
      .map((task) => task.current_run_id!),
  );
  const connections = new Map<string, ConnectionRow | null>();
  const loadConnection = (id: string): ConnectionRow | null => {
    const cached = connections.get(id);
    if (cached !== undefined) return cached;
    const row = store.connections.getConnection(id);
    connections.set(id, row);
    return row;
  };
  const drafts = tasks.map((task) => projectTask(task, runs, loadConnection, input));
  return disambiguateHosts(drafts);
}

function projectTask(
  task: TaskRow,
  currentRuns: ReadonlyMap<string, StageRunListSummary>,
  loadConnection: (id: string) => ConnectionRow | null,
  input: {
    observe: (connectionId: string, agentId: string, endpointGeneration: number) => BoundAgentObservation;
    webBaseUrl: string;
    secrets: readonly string[];
  },
): { taskId: string; agent: TaskCurrentAgentDto | null } {
  if (HIDDEN_TASK_STATUS[task.status] || HIDDEN_WORKFLOW[task.workflow_state]) return { taskId: task.id, agent: null };
  if (!task.current_run_id) return { taskId: task.id, agent: null };
  const run = currentRuns.get(task.current_run_id) ?? null;
  if (!run || run.task_id !== task.id || run.task_stage_id !== task.current_stage_id || run.kind !== "agent") {
    return { taskId: task.id, agent: null };
  }
  if (!OPEN_AGENT_RUN[run.status] || run.auto_reject_parked === 1) return { taskId: task.id, agent: null };
  if (!run.paseo_agent_id || !run.connection_id) return { taskId: task.id, agent: null };
  const connection = loadConnection(run.connection_id);
  if (!connection) return { taskId: task.id, agent: null };
  if (!sameEndpoint(run, connection)) return { taskId: task.id, agent: projected(run, connection, null, "unknown", null, input.secrets) };
  if (isUnreconciledRun(run) || run.status === "starting" || run.pending_switch_json != null) {
    return { taskId: task.id, agent: projected(run, connection, null, "unknown", null, input.secrets) };
  }
  const observed = input.observe(connection.id, run.paseo_agent_id, connection.endpoint_generation);
  const url = buildPaseoAgentUrl({ webBaseUrl: input.webBaseUrl, serverId: resolveServerId(connection), agentId: run.paseo_agent_id });
  if (!observed.endpointMatched || observed.connection !== "connected") {
    return { taskId: task.id, agent: projected(run, connection, null, "disconnected", url, input.secrets) };
  }
  if (run.paseo_unreachable_at != null || !observed.snapshotReady || observed.subscription !== "healthy") {
    return { taskId: task.id, agent: projected(run, connection, null, "unknown", url, input.secrets) };
  }
  const live = observed.liveAgent;
  if (!live || live.archivedAt != null) return { taskId: task.id, agent: projected(run, connection, null, "unknown", null, input.secrets) };
  const execution = classifyExecution(live);
  if (execution === "permission") return { taskId: task.id, agent: projected(run, connection, live, "permission", url, input.secrets) };
  if ((execution === "running" || execution === "initializing") && run.status === "running") {
    return { taskId: task.id, agent: projected(run, connection, live, "running", url, input.secrets) };
  }
  if (STOPPED_EXECUTION[execution]) {
    return { taskId: task.id, agent: projected(run, connection, live, "awaiting_delivery", url, input.secrets) };
  }
  return { taskId: task.id, agent: projected(run, connection, live, "unknown", url, input.secrets) };
}

function projected(
  run: StageRunListSummary,
  connection: ConnectionRow,
  live: NormalizedAgent | null,
  state: TaskCurrentAgentState,
  url: string | null,
  secrets: readonly string[],
): TaskCurrentAgentDto {
  const raw = run.external_session === 1
    ? externalLabel(run, live)
    : (modelLabel(run, live) ?? (run.paseo_agent_id ?? "").slice(0, 8));
  return {
    state,
    hostName: connection.name.trim(),
    label: redactSensitiveText(raw, secrets),
    connectionId: connection.id,
    stageRunId: run.id,
    url,
  };
}

function externalLabel(run: StageRunListSummary, live: NormalizedAgent | null): string {
  const title = live?.title?.trim() || run.paseo_agent_title?.trim() || "";
  if (title) return title;
  return modelLabel(run, live) ?? (run.paseo_agent_id ?? "").slice(0, 8);
}

function modelLabel(run: StageRunListSummary, live: NormalizedAgent | null): string | null {
  const segment = modelSegment(run.provider);
  if (segment) return segment;
  const liveModel = live?.model?.trim() ?? "";
  if (liveModel) return liveModel;
  const full = run.provider?.trim() ?? "";
  return full || null;
}

function modelSegment(provider: string | null | undefined): string | null {
  const trimmed = provider?.trim() ?? "";
  if (!trimmed) return null;
  const slash = trimmed.lastIndexOf("/");
  if (slash < 0) return trimmed;
  const segment = trimmed.slice(slash + 1).trim();
  return segment || null;
}

function disambiguateHosts(drafts: Array<{ taskId: string; agent: TaskCurrentAgentDto | null }>): Map<string, TaskCurrentAgentDto | null> {
  const owners = new Map<string, Set<string>>();
  for (const draft of drafts) {
    if (!draft.agent) continue;
    const ids = owners.get(draft.agent.hostName) ?? new Set<string>();
    ids.add(draft.agent.connectionId);
    owners.set(draft.agent.hostName, ids);
  }
  const listed = new Map<string, TaskCurrentAgentDto | null>();
  for (const draft of drafts) {
    if (!draft.agent) {
      listed.set(draft.taskId, null);
      continue;
    }
    const ids = owners.get(draft.agent.hostName);
    if (!ids || ids.size < 2) {
      listed.set(draft.taskId, draft.agent);
      continue;
    }
    const suffix = draft.agent.connectionId.slice(-4);
    const hostName = draft.agent.hostName ? `${draft.agent.hostName} · ${suffix}` : suffix;
    listed.set(draft.taskId, { ...draft.agent, hostName });
  }
  return listed;
}
