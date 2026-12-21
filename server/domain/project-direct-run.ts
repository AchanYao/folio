import type { ModelCandidate } from "@shared/dto/connection.js";
import { renderErrorHint } from "@shared/errors.js";
import { HttpError, httpError } from "../errors.js";
import { effectiveWorktreeEnabled } from "../project-fields.js";
import { stageEnvMissingFields, stageEnvMissingText, type StageEnvGap } from "../stage-env.js";
import type { FolioStore } from "../store/index.js";
import type { ProjectRow, TaskRow } from "../store/tasks.js";
import type { WorkflowStageInput } from "../store/templates.js";
import { resolveTaskEnv } from "./task-env.js";

/** Parses the project model pool defensively; malformed rows degrade to an empty pool. */
export function projectDefaultModelCandidates(
  project: Pick<ProjectRow, "default_model_candidates_json"> | null | undefined,
): ModelCandidate[] {
  const raw = project?.default_model_candidates_json;
  if (!raw) return [];
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const candidates: ModelCandidate[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const record = item as { provider?: unknown; modeId?: unknown; thinkingOptionId?: unknown };
    if (typeof record.provider !== "string" || !record.provider.trim()) continue;
    const provider = record.provider.trim();
    const slash = provider.indexOf("/");
    if (slash <= 0 || !provider.slice(0, slash).trim() || !provider.slice(slash + 1).trim()) continue;
    const candidate: ModelCandidate = {
      provider,
      modeId: typeof record.modeId === "string" && record.modeId.trim() ? record.modeId.trim() : null,
      thinkingOptionId: typeof record.thinkingOptionId === "string" && record.thinkingOptionId.trim() ? record.thinkingOptionId.trim() : null,
    };
    const key = `${candidate.provider}\0${candidate.modeId ?? ""}\0${candidate.thinkingOptionId ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(candidate);
    if (candidates.length >= 16) break;
  }
  return candidates;
}

/** Missing pieces for a template-less single-stage run. */
export function projectDirectRunEnvGaps(
  store: FolioStore,
  project: ProjectRow | null | undefined,
  candidates: readonly ModelCandidate[] = projectDefaultModelCandidates(project),
): StageEnvGap[] {
  if (!project) return ["connection", "cwd", "model"];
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
  return Boolean(connectionId && store.connections.getConnection(connectionId) && project.default_cwd.trim());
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
  project: ProjectRow,
  isolateWorkspace: boolean,
  candidates: readonly ModelCandidate[] = projectDefaultModelCandidates(project),
): WorkflowStageInput {
  const first = candidates[0];
  if (!first) throw new Error("direct run requires at least one model candidate");
  return {
    position: 0,
    name: "执行",
    kind: "agent",
    prompt_template: project.default_prompt_template ?? "",
    connection_id: project.default_connection_id,
    cwd: project.default_cwd.trim(),
    provider: first.provider,
    mode_id: first.modeId ?? null,
    thinking_option_id: first.thinkingOptionId ?? null,
    model_candidates_json: JSON.stringify(candidates),
    isolate_workspace: isolateWorkspace ? 1 : 0,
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
    max_concurrency: null,
    concurrency_key: null,
  };
}

/** Resolves the project's direct-run models when no explicit candidates are stored. */
export async function resolveProjectDirectRunCandidates(
  store: FolioStore,
  bridge: Parameters<typeof resolveTaskEnv>[1],
  project: ProjectRow,
  connectionIdOverride?: string | null,
): Promise<ModelCandidate[]> {
  const explicit = projectDefaultModelCandidates(project);
  if (explicit.length > 0) return explicit;
  const connectionId = connectionIdOverride?.trim() || project.default_connection_id?.trim();
  if (!connectionId || !store.connections.getConnection(connectionId)) return [];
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
  const stage = buildDirectRunStageInput(project, directRunIsolateWorkspace(freshTask, project), candidates);
  store.workflow.insertCustomTaskStages(freshTask.id, [stage], stamp);
  store.tasks.updateTask(freshTask.id, { template_id: null, updated_at: stamp });
}
