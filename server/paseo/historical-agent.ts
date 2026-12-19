import type { HistoricalAgentDto } from "@shared/dto/connection.js";
import type { ConnectionRow } from "../store/connections.js";
import { isUnreconciledRun, type StageRunRow } from "../store/stage-runs.js";
import type { TaskRow } from "../store/tasks.js";
import type { TaskStageRow } from "../store/workflow.js";
import { sameEndpoint } from "../domain/ports/paseo-helpers.js";
import { resolveServerId } from "./current-workspace.js";
import { buildPaseoAgentUrl } from "./web-url.js";

type AgentLink = { url: string; agentId: string; connection: ConnectionRow };

export function resolveStageRunAgentUrl(
  run: StageRunRow,
  loadConnection: (connectionId: string) => ConnectionRow | null,
  webBaseUrl: string,
): string | null {
  return resolveRunAgentLink(run, loadConnection, webBaseUrl)?.url ?? null;
}

export function resolveLatestHistoricalAgent(input: {
  task: TaskRow;
  currentStage: TaskStageRow | null;
  stages: TaskStageRow[];
  archivedStages: TaskStageRow[];
  runs: StageRunRow[];
  loadConnection: (connectionId: string) => ConnectionRow | null;
  webBaseUrl: string;
}): HistoricalAgentDto | null {
  const { task, currentStage, stages, archivedStages, runs, loadConnection, webBaseUrl } = input;
  if (task.status === "done" || task.workflow_state === "completed" || task.status === "closed" || task.workflow_state === "closed") return null;
  if (task.workflow_state === "idle" || task.workflow_state === "waiting_slot" || task.workflow_state === "waiting_dependencies") return null;
  if (!currentStage || (currentStage.kind !== "human_only" && currentStage.kind !== "delay")) return null;
  for (let index = runs.length - 1; index >= 0; index -= 1) {
    const run = runs[index]!;
    if (run.id === task.current_run_id || run.kind !== "agent") continue;
    const link = resolveRunAgentLink(run, loadConnection, webBaseUrl);
    if (!link) continue;
    const stage = stages.find((item) => item.id === run.task_stage_id) ?? archivedStages.find((item) => item.id === run.task_stage_id);
    return {
      url: link.url,
      agentId: link.agentId,
      stageId: run.task_stage_id,
      stageName: stage?.name?.trim() ?? "",
      stageRunId: run.id,
      connectionId: link.connection.id,
      connectionName: link.connection.name.trim(),
    };
  }
  return null;
}

function resolveRunAgentLink(
  run: StageRunRow,
  loadConnection: (connectionId: string) => ConnectionRow | null,
  webBaseUrl: string,
): AgentLink | null {
  if (run.kind !== "agent" || isUnreconciledRun(run)) return null;
  const agentId = textId(run.paseo_agent_id);
  const connectionId = textId(run.connection_id);
  if (!agentId || !connectionId) return null;
  const connection = loadConnection(connectionId);
  if (!sameEndpoint(run, connection)) return null;
  const url = buildPaseoAgentUrl({ webBaseUrl, serverId: resolveServerId(connection), agentId });
  return url ? { url, agentId, connection } : null;
}

function textId(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed || null;
}
