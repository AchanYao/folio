import type { ModelCandidate } from "@shared/dto/connection.js";
import { renderErrorHint } from "@shared/errors.js";
import { HttpError, httpError } from "../errors.js";
import { effectiveWorktreeEnabled } from "../project-fields.js";
import { stageEnvMissingFields, stageEnvMissingText, type StageEnvGap } from "../stage-env.js";
import type { FolioStore } from "../store/index.js";
import type { ProjectRow, TaskRow } from "../store/tasks.js";
import type { WorkflowStageInput } from "../store/templates.js";
import { projectDefaultModelCandidates, resolveTaskEnv } from "./task-env.js";

export { projectDefaultModelCandidates };

export function projectUsesWebhook(store: FolioStore, project: ProjectRow): boolean {
  return Boolean(project.default_connection_id && store.connections.getConnection(project.default_connection_id)?.driver_type === "webhook");
}

/** Missing pieces for a template-less single-stage run. */
export function projectDirectRunEnvGaps(
  store: FolioStore,
  project: ProjectRow | null | undefined,
  candidates: readonly ModelCandidate[] = projectDefaultModelCandidates(project),
): StageEnvGap[] {
  if (!project) return ["connection", "cwd", "model"];
  if (projectUsesWebhook(store, project)) return [];
  const gaps: StageEnvGap[] = [];
  const connectionId = project.default_connection_id?.trim();
  if (!connectionId || !store.connections.getConnection(connectionId)) gaps.push("connection");
  if (!project.default_cwd.trim()) gaps.push("cwd");
  if (candidates.length === 0) gaps.push("model");
  return gaps;
}

/** Connection + directory are enough to qualify; models can be resolved from Paseo profiles or the catalog. */
export function hasProjectDirectRunEnv(store: FolioStore, project: ProjectRow | null | undefined): boolean {
  if (!project) return false;
  const connectionId = project.default_connection_id?.trim();
  return projectUsesWebhook(store, project) || Boolean(connectionId && store.connections.getConnection(connectionId) && project.default_cwd.trim());
}

/** Enters the direct-run branch when host+cwd are valid or explicit models exist. */
export function entersDirectRun(store: FolioStore, project: ProjectRow | null | undefined): boolean {
  if (!project) return false;
  return hasProjectDirectRunEnv(store, project) || projectDefaultModelCandidates(project).length > 0;
}

export function directRunStageEnvError(gaps: readonly StageEnvGap[]): HttpError {
  const copy = stageEnvMissingText(gaps);
  const params = { fields: stageEnvMissingFields(gaps) };
  const error = new HttpError(400, "stage_env_missing", copy.zh, renderErrorHint("workflow.stage_env_missing", "zh", params), copy.en);
  error.errorKey = "workflow.stage_env_missing";
  error.errorParams = params;
  return error;
}

/** Snapshot for a template-less single-stage run. The environment is frozen into the stage. */
export function buildDirectRunStageInput(
  store: FolioStore,
  project: ProjectRow,
  isolateWorkspace: boolean,
  candidates: readonly ModelCandidate[] = projectDefaultModelCandidates(project),
): WorkflowStageInput {
  const webhook = projectUsesWebhook(store, project);
  const first = candidates[0];
  if (!first && !webhook) throw new Error("direct run requires at least one model candidate");
  return {
    position: 0,
    name: "执行",
    kind: "agent",
    prompt_template: project.default_prompt_template ?? "",
    connection_id: project.default_connection_id,
    cwd: webhook ? null : project.default_cwd.trim(),
    provider: webhook ? null : first!.provider,
    mode_id: webhook ? null : first!.modeId ?? null,
    thinking_option_id: webhook ? null : first!.thinkingOptionId ?? null,
    model_candidates_json: webhook ? "[]" : JSON.stringify(candidates),
    isolate_workspace: !webhook && isolateWorkspace ? 1 : 0,
    delay_seconds: null,
    timeout_seconds: null,
    timeout_escalation: null,
    wait_until: null,
    wait_until_time: null,
    wait_timezone: null,
    auto_advance: 1,
    default_reject_position: null,
    allow_agent_edit_task: 0,
    allow_agent_spawn_tasks: 0,
    allow_agent_edit_future_stages: 0,
    allow_agent_submit_setup_proposal: 0,
    allow_agent_dispatch: 0,
    host_weight: 1,
    resource_claims_json: "[]",
  };
}

/** Resolves the project's direct-run models when no explicit candidates are stored. */
export async function resolveProjectDirectRunCandidates(
  store: FolioStore,
  bridge: Parameters<typeof resolveTaskEnv>[1],
  project: ProjectRow,
  connectionIdOverride?: string | null,
): Promise<ModelCandidate[]> {
  const connectionId = connectionIdOverride?.trim() || project.default_connection_id?.trim();
  const connection = connectionId ? store.connections.getConnection(connectionId) : null;
  if (connection?.driver_type === "webhook") return [];
  const explicit = projectDefaultModelCandidates(project);
  if (explicit.length > 0) return explicit;
  if (!connection) return [];
  const resolved = await resolveTaskEnv(store, bridge, project, { connectionId });
  return resolved.candidates;
}

export function directRunIsolateWorkspace(
  task: Pick<TaskRow, "worktree_enabled">,
  project: Pick<ProjectRow, "worktree_enabled">,
): boolean {
  return effectiveWorktreeEnabled(task, project);
}

/** Pre-transaction auto-model probe for the template-less direct-run branch. */
export async function resolveDirectStart(
  store: FolioStore,
  bridge: Parameters<typeof resolveTaskEnv>[1],
  task: TaskRow | null,
  state: { hasSnapshot: boolean; hasCustom: boolean; hasTemplateOverride: boolean; dispatchPending: boolean },
): Promise<{ connectionId: string | null; candidates: ModelCandidate[] } | null> {
  if (!task || state.hasSnapshot || task.workflow_state !== "idle" || state.hasCustom || state.hasTemplateOverride || task.template_id || state.dispatchPending) {
    return null;
  }
  const project = store.tasks.getProject(task.project_id);
  if (!project || project.default_template_id || !entersDirectRun(store, project) || projectDefaultModelCandidates(project).length > 0) {
    return null;
  }
  return {
    connectionId: project.default_connection_id?.trim() || null,
    candidates: await resolveProjectDirectRunCandidates(store, bridge, project),
  };
}

/** Binds or rejects the template-less single-stage run inside the start transaction. */
export function startDirectRunWorkflow(
  store: FolioStore,
  task: TaskRow,
  resolved: { connectionId: string | null; candidates: ModelCandidate[] } | null,
  stamp: string,
): void {
  const project = store.tasks.getProject(task.project_id);
  if (!project || !entersDirectRun(store, project)) {
    throw httpError(400, "no_template", "template.none_available");
  }
  const explicit = projectDefaultModelCandidates(project);
  const connectionId = project.default_connection_id?.trim() || null;
  const candidates = explicit.length > 0 ? explicit : resolved && resolved.connectionId === connectionId ? resolved.candidates : [];
  const gaps = projectDirectRunEnvGaps(store, project, candidates);
  if (gaps.length > 0) throw directRunStageEnvError(gaps);
  const freshTask = store.tasks.getTask(task.id) ?? task;
  const stage = buildDirectRunStageInput(store, project, directRunIsolateWorkspace(freshTask, project), candidates);
  store.workflow.insertCustomTaskStages(freshTask.id, [stage], stamp);
  store.tasks.updateTask(freshTask.id, { template_id: null, resource_template_id: null, updated_at: stamp });
}
