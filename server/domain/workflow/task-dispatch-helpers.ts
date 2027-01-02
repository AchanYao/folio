import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import type { ModelCandidate } from "@shared/dto/connection.js";
import { assertProjectActive } from "../../default-project.js";
import { httpError } from "../../errors.js";
import type { StartWorktree } from "../../project-fields.js";
import { stageEnvIssuesError } from "../../stage-env.js";
import type { FolioStore } from "../../store/index.js";
import type { ProjectRow, TaskRow } from "../../store/tasks.js";
import type { WorkflowStageRow } from "../../store/templates.js";
import { hasProjectDirectRunEnv, projectDefaultModelCandidates, projectUsesWebhook } from "../project-direct-run.js";
import { assertExplicitConnectionsExist, assertPendingStagesEnv, projectEnvStages } from "../stage-env-validation.js";
import type { DispatchRequest, SplitChildSpec } from "../task-dispatch-parse.js";

export function freezeDispatchWorktree(
  task: TaskRow,
  override: StartWorktree,
  target: ProjectRow,
): { worktree_enabled?: number; worktree_base?: string | null; worktree_frozen: number } {
  if (task.worktree_frozen !== 0) return { worktree_frozen: 1 };
  const enabled = override.enabled !== undefined
    ? (override.enabled == null ? target.worktree_enabled : override.enabled)
    : (task.worktree_enabled ?? target.worktree_enabled);
  const base = Object.hasOwn(override, "base")
    ? override.base ?? null
    : (task.worktree_base !== null ? task.worktree_base : target.worktree_base);
  return { worktree_enabled: enabled, worktree_base: base, worktree_frozen: 1 };
}

export function frozenChildWorktree(
  worktree: StartWorktree,
  project: ProjectRow,
): { worktree_enabled: number; worktree_base: string | null } {
  const enabled = worktree.enabled !== undefined ? (worktree.enabled ?? project.worktree_enabled) : project.worktree_enabled;
  const base = Object.hasOwn(worktree, "base") ? worktree.base ?? null : project.worktree_base;
  return { worktree_enabled: enabled, worktree_base: base };
}

export async function resolveDispatchDirectModels(
  store: FolioStore,
  resolveProjectModels: (project: ProjectRow, connectionId?: string | null) => Promise<ModelCandidate[]>,
  defaultProjectId: string,
  request: DispatchRequest,
): Promise<Map<string, ModelCandidate[]>> {
  const resolved = new Map<string, ModelCandidate[]>();
  const collect = async (project: ProjectRow, connectionId?: string | null) => {
    if (projectDefaultModelCandidates(project).length > 0) return;
    const hostId = connectionId?.trim() || "";
    const key = `${project.id}\0${hostId}`;
    if (resolved.has(key)) return;
    resolved.set(key, await resolveProjectModels(project, hostId || null));
  };
  if (request.action === "run_direct") {
    const target = request.projectId ? store.tasks.getProject(request.projectId) : store.tasks.getProject(defaultProjectId);
    if (!target || projectDefaultModelCandidates(target).length > 0) return resolved;
    const hosts = new Set<string>();
    for (const stage of request.stages) {
      if (stage.kind !== "agent" || stage.provider?.trim()) continue;
      hosts.add(stage.connection_id?.trim() || target.default_connection_id?.trim() || "");
    }
    if (hosts.size === 0) hosts.add(target.default_connection_id?.trim() || "");
    for (const hostId of hosts) await collect(target, hostId || null);
  } else if (request.action === "split") {
    for (const spec of request.tasks) {
      if (spec.stages || spec.templateId) continue;
      const project = spec.projectId ? store.tasks.getProject(spec.projectId) : store.tasks.getProject(defaultProjectId);
      if (!project || project.default_template_id || !hasProjectDirectRunEnv(store, project)) continue;
      await collect(project, project.default_connection_id);
    }
  }
  return resolved;
}

export function prepareSplitChild(
  store: FolioStore,
  task: TaskRow,
  spec: SplitChildSpec,
  autoModels: ReadonlyMap<string, ModelCandidate[]>,
): {
  project: ProjectRow;
  templateId: string | null;
  directRun: boolean;
  directCandidates: ModelCandidate[];
} {
  const project = spec.projectId ? store.tasks.getProject(spec.projectId) : store.tasks.getProject(task.project_id);
  if (!project) throw httpError(400, "bad_project", "project.not_found");
  assertProjectActive(project);
  let templateId = spec.templateId;
  let templateStages: WorkflowStageRow[] | null = null;
  let directRun = false;
  let directCandidates: ModelCandidate[] = [];
  if (!spec.stages) {
    templateId = templateId ?? project.default_template_id;
    if (templateId) templateStages = store.workflow.requireTaskTemplate(templateId).stages;
    else if (project.id === DEFAULT_PROJECT_ID) throw httpError(400, "dispatch_recursive", "workflow.dispatch_recursive");
    else if (hasProjectDirectRunEnv(store, project)) directRun = true;
    else throw httpError(400, "no_template", "template.none_available");
    if (directRun) {
      directCandidates = projectDefaultModelCandidates(project).length > 0
        ? projectDefaultModelCandidates(project)
        : autoModels.get(`${project.id}\0${project.default_connection_id?.trim() ?? ""}`) ?? [];
      if (spec.autoStart && directCandidates.length === 0 && !projectUsesWebhook(store, project)) {
        throw stageEnvIssuesError([{ position: 0, name: "执行", gaps: ["model"], childTitle: spec.title }]);
      }
    }
  }
  if (spec.stages) {
    assertExplicitConnectionsExist(store, spec.stages);
    if (spec.autoStart) {
      assertPendingStagesEnv(store, null, project, projectEnvStages(spec.stages, 0), [], { childTitle: spec.title });
    }
  } else if (spec.autoStart && templateStages) {
    assertExplicitConnectionsExist(store, templateStages);
    assertPendingStagesEnv(store, null, project, projectEnvStages(templateStages, 0), [], { childTitle: spec.title });
  }
  return { project, templateId, directRun, directCandidates };
}
