import type { StageKind } from "@shared/vocab.js";
import { capabilitiesForDriver } from "@shared/dto/execution-driver.js";
import { isolationGroupKey, isolationRoles } from "@shared/workspace-isolation.js";
import { httpError } from "../errors.js";
import { effectiveWorktreeEnabled } from "../project-fields.js";
import { stageEnvIssuesError, type StageEnvGap, type StageEnvIssue } from "../stage-env.js";
import type { FolioStore } from "../store/index.js";
import type { StageRunRow } from "../store/stage-runs.js";
import type { ProjectRow, TaskRow } from "../store/tasks.js";
import type { TaskStageRow } from "../store/workflow.js";
import { candidates } from "./workflow/rules.js";

export type StageEnvLike = {
  id?: string;
  position: number;
  name: string;
  kind: string;
  status?: string;
  connection_id: string | null;
  cwd: string | null;
  provider: string | null;
  mode_id: string | null;
  thinking_option_id: string | null;
  model_candidates_json: string;
  isolate_workspace?: number;
  carried_workspace_run_id?: string | null;
};

type StageEnvFinding = {
  stageId: string | null;
  issue: StageEnvIssue;
};

export function stageSupportsWorktree(store: FolioStore, connectionId: string | null | undefined): boolean {
  const type = connectionId ? store.connections.getConnection(connectionId)?.driver_type : undefined;
  return capabilitiesForDriver(type ?? "paseo").worktree;
}

/** Converts template or custom stage definitions to positioned env-validation records. */
export function projectEnvStages(
  stages: ReadonlyArray<Pick<StageEnvLike, "name" | "kind" | "connection_id" | "cwd" | "provider" | "mode_id" | "thinking_option_id" | "model_candidates_json" | "isolate_workspace">>,
  offset: number,
): StageEnvLike[] {
  return stages.map((stage, index) => ({
    position: offset + index,
    name: stage.name,
    kind: stage.kind,
    connection_id: stage.connection_id,
    cwd: stage.cwd,
    provider: stage.provider,
    mode_id: stage.mode_id,
    thinking_option_id: stage.thinking_option_id,
    model_candidates_json: stage.model_candidates_json,
    isolate_workspace: stage.isolate_workspace ?? 0,
  }));
}

/** Rejects any agent stage whose explicit connection_id no longer exists. */
export function assertExplicitConnectionsExist(
  store: FolioStore,
  stages: ReadonlyArray<{ kind: string; connection_id: string | null }>,
): void {
  for (const stage of stages) {
    if (stage.kind !== "agent") continue;
    if (stage.connection_id && !store.connections.getConnection(stage.connection_id)) {
      throw httpError(400, "bad_connection", "connection.not_found");
    }
  }
}

/**
 * Matches AgentReuseFlow / CreationFlow isolation reuse rules: only an isolated-group
 * follower whose owner already has a carried workspace or prior run with an agent/workspace
 * ID is exempt from connection and cwd checks (never from model).
 */
export function reusesExistingWorkspaceInStages(
  store: FolioStore,
  task: Pick<TaskRow, "id" | "worktree_enabled">,
  project: ProjectRow | null,
  stages: readonly StageEnvLike[],
  runs: readonly StageRunRow[],
  target: StageEnvLike,
): boolean {
  if (!project || !effectiveWorktreeEnabled(task, project)) return false;
  const roles = isolationRoles(stages.map((item) => ({
    position: item.position,
    kind: stageSupportsWorktree(store, item.connection_id ?? project.default_connection_id) ? item.kind as StageKind : "human_only",
    isolateWorkspace: item.isolate_workspace === 1,
    groupKey: isolationGroupKey(
      item.connection_id ?? project.default_connection_id ?? null,
      item.cwd || project.default_cwd || null,
    ),
  })));
  const role = roles.get(target.position);
  if (role?.role !== "follower") return false;
  const owner = stages.find((item) => item.position === role.ownerPosition);
  if (!owner?.id) return false;
  if (owner.carried_workspace_run_id) {
    const carried = runs.find((run) => run.id === owner.carried_workspace_run_id)
      ?? store.runs.getStageRun(owner.carried_workspace_run_id);
    if (carried?.task_id === task.id && carried.paseo_workspace_id) return true;
  }
  return runs.some((run) => run.task_stage_id === owner.id && Boolean(run.paseo_agent_id || run.paseo_workspace_id));
}

/** Returns missing runtime environment fields for one agent stage. */
export function stageEnvGapsForStage(
  store: FolioStore,
  stage: StageEnvLike,
  project: ProjectRow | null,
  reusesWorkspace = false,
): StageEnvGap[] {
  if (stage.kind !== "agent") return [];
  const connectionId = (stage.connection_id ?? project?.default_connection_id ?? "").trim();
  const connection = connectionId ? store.connections.getConnection(connectionId) : null;
  return store.validateExecutionEnvironment(connection?.driver_type ?? "paseo", {
    hasConnection: Boolean(connection), hasCwd: Boolean((stage.cwd || project?.default_cwd || "").trim()),
    hasModel: connection?.driver_type === "webhook" || candidates(stage as TaskStageRow).length > 0, reusesWorkspace,
  });
}

function collectPendingStageEnvFindings(
  store: FolioStore,
  task: Pick<TaskRow, "id" | "worktree_enabled"> | null,
  project: ProjectRow | null,
  stages: readonly StageEnvLike[],
  runs: readonly StageRunRow[],
  options?: { childTitle?: string },
): StageEnvFinding[] {
  const ordered = [...stages].sort((a, b) => a.position - b.position);
  const findings: StageEnvFinding[] = [];
  for (const stage of ordered) {
    if (stage.kind !== "agent") continue;
    if (stage.status === "delivered" || stage.status === "skipped") continue;
    const reusesWorkspace = task
      ? reusesExistingWorkspaceInStages(store, task, project, ordered, runs, stage)
      : false;
    const gaps = stageEnvGapsForStage(store, stage, project, reusesWorkspace);
    if (gaps.length === 0) continue;
    findings.push({
      stageId: stage.id ?? null,
      issue: {
        position: stage.position,
        name: stage.name,
        gaps,
        ...(options?.childTitle ? { childTitle: options.childTitle } : {}),
      },
    });
  }
  return findings;
}

/** Validates every pending agent stage in order; throws 400 stage_env_missing with all gaps. */
export function assertPendingStagesEnv(
  store: FolioStore,
  task: Pick<TaskRow, "id" | "worktree_enabled"> | null,
  project: ProjectRow | null,
  stages: readonly StageEnvLike[],
  runs: readonly StageRunRow[],
  options?: { childTitle?: string },
): void {
  for (const stage of stages) {
    if (stage.kind === "agent" && stage.status !== "delivered" && stage.status !== "skipped" && stage.isolate_workspace === 1
      && !stageSupportsWorktree(store, stage.connection_id ?? project?.default_connection_id)) {
      throw httpError(400, "bad_isolation", "connection.webhook_no_worktree");
    }
  }
  const findings = collectPendingStageEnvFindings(store, task, project, stages, runs, options);
  if (findings.length > 0) {
    throw stageEnvIssuesError(findings.map((item) => item.issue));
  }
}

/**
 * Diff-based gate for workflow patches and template migrations: rejects any newly
 * introduced (stageId, gap) on pending agent stages while allowing incremental repairs.
 */
export function assertPatchNoNewStageEnvGaps(
  store: FolioStore,
  task: Pick<TaskRow, "id" | "worktree_enabled">,
  project: ProjectRow | null,
  beforeStages: readonly StageEnvLike[],
  afterStages: readonly StageEnvLike[],
  runs: readonly StageRunRow[],
): void {
  const before = collectPendingStageEnvFindings(store, task, project, beforeStages, runs);
  const known = new Set<string>();
  for (const item of before) {
    if (!item.stageId) continue;
    for (const gap of item.issue.gaps) known.add(`${item.stageId}\0${gap}`);
  }
  const introduced: StageEnvIssue[] = [];
  for (const item of collectPendingStageEnvFindings(store, task, project, afterStages, runs)) {
    const newGaps = item.stageId
      ? item.issue.gaps.filter((gap) => !known.has(`${item.stageId}\0${gap}`))
      : item.issue.gaps;
    if (newGaps.length === 0) continue;
    introduced.push({ ...item.issue, gaps: newGaps });
  }
  if (introduced.length > 0) {
    throw stageEnvIssuesError(introduced);
  }
}
