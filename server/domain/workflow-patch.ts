import { createHash } from "node:crypto";
import type { StageKind } from "@shared/vocab.js";
import type { WorkflowPatchSummary } from "@shared/dto/workflow.js";
import { MAX_REJECT_LIMIT_PROMPT } from "@shared/reject-policy.js";
import { isolationGroupKey, isolationRoles } from "@shared/workspace-isolation.js";
import { effectiveHostWeight, isHostWeight, parseResourceClaimsJson } from "@shared/resource-pools.js";
import { newId } from "../crypto.js";
import { type FolioStore } from "../store/index.js";
import { TASK_STAGE_CONFIG_COLUMNS, type TaskStageRow } from "../store/workflow.js";
import { type StageRunRow } from "../store/stage-runs.js";
import { assertPromptLength } from "../store/prompt-templates.js";
import type { ProjectRow, TaskRow } from "../store/tasks.js";
import type { ConnectionRow } from "../store/connections.js";
import { HttpError, httpError } from "../errors.js";
import { assertRoleIdsExist } from "../roles.js";
import { effectiveWorktreeEnabled } from "../project-fields.js";
import { sameEndpoint } from "./ports/paseo-helpers.js";
import { isCurrentStageResourcesFrozen } from "./resource-pools/guards.js";
import { validateResourceClaimsList } from "./resource-pools/settings.js";
import { workspaceOriginCwd } from "./workflow-archive.js";
import { assertPatchNoNewStageEnvGaps, stageSupportsWorktree, type StageEnvLike } from "./stage-env-validation.js";
import { isTaskClosed } from "./task-closure.js";

const OPEN_RUNS: Record<string, true> = { starting: true, running: true, waiting_human: true, waiting_timer: true, awaiting_delivery: true };
const COMMON_FIELDS = ["name", "prompt_template", "auto_advance", "default_reject_position"] as const;
const AGENT_FIELDS = ["provider", "mode_id", "thinking_option_id", "model_candidates_json", "timeout_seconds", "timeout_escalation", "allow_agent_edit_task", "allow_agent_spawn_tasks", "allow_agent_edit_future_stages", "allow_agent_submit_setup_proposal", "allow_agent_dispatch", "connection_id", "cwd", "isolate_workspace", "host_weight", "resource_claims_json", "role_id", "shared_prompt_id"] as const;
const DELAY_FIELDS = ["delay_seconds", "wait_until", "wait_until_time", "wait_timezone"] as const;
const ISOLATION_FIELDS: Record<string, true> = { connection_id: true, cwd: true, isolate_workspace: true };
const POLICY_KEYS = ["max_rejects", "reject_limit_prompt", "archive_agent_on_stage_deliver", "archive_workspace_on_workflow_complete", "reuse_stage_agent"] as const;

type StageColumn = (typeof TASK_STAGE_CONFIG_COLUMNS)[number];
type Config = Record<StageColumn, string | number | null>;
type PolicyKey = (typeof POLICY_KEYS)[number];
type Policy = Record<PolicyKey, string | number>;

export type StageFieldPatch = Partial<{
  name: string;
  prompt_template: string;
  auto_advance: number;
  default_reject_position: number | null;
  provider: string | null;
  mode_id: string | null;
  thinking_option_id: string | null;
  model_candidates_json: string;
  timeout_seconds: number | null;
  timeout_escalation: "inbox" | "inbox_and_notify" | null;
  allow_agent_edit_task: number;
  allow_agent_spawn_tasks: number;
  allow_agent_edit_future_stages: number;
  allow_agent_submit_setup_proposal: number;
  allow_agent_dispatch: number;
  connection_id: string | null;
  cwd: string | null;
  isolate_workspace: number;
  delay_seconds: number | null;
  wait_until: string | null;
  wait_until_time: string | null;
  wait_timezone: string | null;
}> & Partial<{
  host_weight: number | null;
  resource_claims_json: string;
  role_id: string | null;
  shared_prompt_id: string | null;
}>;

export type WorkflowPatchOp =
  | { op: "update_stage"; stageId: string; fields: StageFieldPatch }
  | { op: "insert_stage"; at: number; id?: string; sourceStageId?: string | null; stage: StageFieldPatch & { name: string; kind: StageKind } }
  | { op: "remove_stage"; stageId: string }
  | { op: "reorder_stages"; stageIds: string[] }
  | { op: "update_policy"; max_rejects?: number; reject_limit_prompt?: string; archive_agent_on_stage_deliver?: number; archive_workspace_on_workflow_complete?: number; reuse_stage_agent?: number };

export type PatchActor = { kind: "human" | "agent" | "system"; name: string };
type PatchIssue = { code: string; zh: string; en: string; stageId?: string };

type Zone = "delivered" | "current" | "future";
type MutableStage = {
  id: string;
  zone: Zone;
  origin: TaskStageRow | null;
  sourceStageId: string | null;
  status: TaskStageRow["status"];
  config: Config;
  explicitReject: boolean;
  explicitPromptBinding?: boolean;
  previousAgentStageId: string | null;
};

type Compiled = {
  ok: true;
  summary: WorkflowPatchSummary;
  dirty: boolean;
  task: TaskRow;
  stages: MutableStage[];
  policy: Policy | null;
  removed: TaskStageRow[];
};

const issue = (code: string, zh: string, en: string, stageId?: string): PatchIssue => ({ code, zh, en, ...(stageId ? { stageId } : {}) });

export function partitionTaskStages(task: TaskRow, stages: TaskStageRow[], runs: StageRunRow[]): {
  delivered: TaskStageRow[];
  current: TaskStageRow[];
  future: TaskStageRow[];
} {
  const protectedIds = new Set(runs.filter((run) => run.task_stage_id && (OPEN_RUNS[run.status] === true || run.unreconciled_nonce != null || run.paseo_unreachable_at != null)).map((run) => run.task_stage_id));
  const delivered: TaskStageRow[] = [];
  const current: TaskStageRow[] = [];
  const future: TaskStageRow[] = [];
  for (const stage of stages) {
    // A delivered stage that is still current is a pause, not history: safe fields stay patchable.
    const pausedCurrent = stage.id === task.current_stage_id && stage.status === "delivered";
    if ((stage.status === "delivered" || stage.status === "skipped") && !pausedCurrent) delivered.push(stage);
    else if (pausedCurrent || stage.id === task.current_stage_id || stage.status === "active" || protectedIds.has(stage.id)) current.push(stage);
    else future.push(stage);
  }
  return { delivered, current, future };
}

export function plannedStageId(taskId: string, key: string): string {
  return `tstg_${createHash("sha256").update(`workflow-patch\0${taskId}\0${key}`).digest("hex").slice(0, 16)}`;
}

export function validateWorkflowPatchResources(store: FolioStore, ops: WorkflowPatchOp[], projectId: string | null): void {
  for (const op of ops) {
    if (op.op === "update_stage" && op.fields.resource_claims_json !== undefined) {
      const parsed = parseResourceClaimsJson(op.fields.resource_claims_json);
      if (!parsed.ok) throw httpError(400, "bad_field", "resource.claims_invalid");
      validateResourceClaimsList(store, parsed.claims, projectId);
    }
    if (op.op === "insert_stage" && op.stage.resource_claims_json !== undefined) {
      const parsed = parseResourceClaimsJson(op.stage.resource_claims_json);
      if (!parsed.ok) throw httpError(400, "bad_field", "resource.claims_invalid");
      validateResourceClaimsList(store, parsed.claims, projectId);
    }
  }
}

export function tryCompileWorkflowPatch(
  store: FolioStore,
  taskId: string,
  ops: WorkflowPatchOp[],
  options?: { skipResourceDbValidation?: boolean },
): Compiled | { ok: false; issue: PatchIssue } {
  const task = store.tasks.getTask(taskId);
  if (!task) throw httpError(404, "not_found", "task.not_found");
  if (isTaskClosed(task)) return { ok: false, issue: issue("migration_task_closed", "任务已关闭，不能修改流程。", "This task is closed and its workflow cannot be changed.") };
  if (task.status === "done" || task.workflow_state === "completed") {
    return { ok: false, issue: issue("migration_task_completed", "已完成任务不能修改流程。", "A completed task's workflow cannot be changed.") };
  }
  const stages = store.workflow.listTaskStages(taskId);
  if (!stages.length) return { ok: false, issue: issue("migration_not_bound", "任务尚未绑定流程快照。", "This task has no workflow snapshot yet.") };
  const runs = store.runs.listStageRuns(taskId);
  const project = store.tasks.getProject(task.project_id);
  const built = applyOps(task, stages, runs, ops);
  if (!built.ok) return built;
  // Driver capability is independent of whether this task currently creates worktrees.
  for (const stage of built.stages) {
    if (stage.zone === "delivered" || stage.config.kind !== "agent" || stage.config.isolate_workspace !== 1) continue;
    // A paused, delivered stage is still editable. Preserve its historical
    // placement only until a patch changes the isolation declaration or target.
    if (stage.status === "delivered" && stage.origin?.isolate_workspace === 1 && stage.origin.connection_id === stage.config.connection_id) continue;
    if (!stageSupportsWorktree(store, resolvedConnection(stage, project))) {
      throw httpError(400, "bad_isolation", "connection.webhook_no_worktree");
    }
  }
  const patchedRoleIds: Array<string | null | undefined> = [];
  for (const op of ops) {
    if (op.op === "update_stage" && op.fields.role_id) patchedRoleIds.push(op.fields.role_id);
    if (op.op === "insert_stage" && op.stage.role_id) patchedRoleIds.push(op.stage.role_id);
  }
  if (!options?.skipResourceDbValidation) {
    validateWorkflowPatchResources(store, ops, task.project_id);
  }
  if (patchedRoleIds.length > 0) assertRoleIdsExist(store, patchedRoleIds);
  for (const stage of built.stages) {
    const config = stage.config;
    const local = config.prompt_template as string;
    if (stage.explicitPromptBinding) {
      Object.assign(config, store.promptTemplates.snapshot({ kind: config.kind as StageKind, shared_prompt_id: config.shared_prompt_id as string | null, prompt_template: local }));
    } else if (local !== stage.origin?.prompt_template) {
      assertPromptLength(config.shared_prompt_content as string | null, local);
    }
    if (!stage.origin || stage.zone !== "current") continue;
    const weightChanged = effectiveHostWeight({ kind: stage.origin.kind, host_weight: stage.origin.host_weight })
      !== effectiveHostWeight({ kind: String(stage.config.kind), host_weight: (stage.config.host_weight as number | null | undefined) ?? null });
    const claimsChanged = (stage.origin.resource_claims_json ?? "[]") !== (config.resource_claims_json ?? "[]");
    if ((weightChanged || claimsChanged) && isCurrentStageResourcesFrozen(store, task, stage.id)) {
      return {
        ok: false,
        issue: issue(
          "resource_claim_active",
          `阶段「${stage.config.name}」已有已准入或未结清的运行，不能修改宿主机权重或资源占用。`,
          `Stage “${stage.config.name}” has an admitted or active run, so host weight and resource claims cannot be changed.`,
          stage.id,
        ),
      };
    }
  }
  const remaining = remainingIssue(task, stages, built.stages, built.originalFuture);
  if (remaining) return { ok: false, issue: remaining };
  const locked = unlockIssue(store, taskId, built.removed);
  if (locked) return { ok: false, issue: locked };
  const workspace = workspaceIssue(store, task, project, stages, runs, built.stages);
  if (workspace) return { ok: false, issue: workspace };
  const schedule = built.stages.map((stage) => delayScheduleIssue(stage)).find((item) => item != null);
  if (schedule) return { ok: false, issue: schedule };
  assertPatchNoNewStageEnvGaps(
    store,
    task,
    project,
    stages,
    built.stages.map((stage, position) => envStageFromMutable(stage, position)),
    runs,
  );
  const summary = summarize(stages, built.stages, built.policy, task);
  const dirty = summary.updatedStages.length > 0 || summary.insertedStages.length > 0 || summary.removedStages.length > 0 || summary.reordered || summary.policies.length > 0
    || built.stages.some((stage) => stage.origin && stage.origin.default_reject_position !== stage.config.default_reject_position);
  return { ok: true, summary, dirty, task, stages: built.stages, policy: built.policy, removed: built.removed };
}

export function applyWorkflowPatch(
  store: FolioStore,
  taskId: string,
  ops: WorkflowPatchOp[],
  actor: PatchActor,
  options?: { activityBody?: string; activityKind?: string },
): { task: TaskRow; stages: TaskStageRow[]; changed: boolean } {
  const run = () => {
    const compiled = tryCompileWorkflowPatch(store, taskId, ops);
    if (!compiled.ok) throw new HttpError(409, compiled.issue.code, compiled.issue.zh, undefined, compiled.issue.en);
    if (!compiled.dirty) return { task: compiled.task, stages: store.workflow.listTaskStages(taskId), changed: false };
    const timestamp = new Date().toISOString();
    store.workflow.writeWorkflowPatch({
      taskId,
      timestamp,
      updates: compiled.stages.filter((stage) => stage.origin).map((stage) => ({ id: stage.id, values: changedColumns(stage) })),
      archiveIds: compiled.removed.map((stage) => stage.id),
      inserts: compiled.stages.filter((stage) => !stage.origin).map((stage) => ({
        id: stage.id,
        source_stage_id: stage.sourceStageId,
        previous_agent_stage_id: stage.previousAgentStageId,
        position: positionOf(compiled.stages, stage.id),
        values: stage.config,
      })),
      layout: compiled.stages.map((stage, position) => ({
        id: stage.id, position, default_reject_position: stage.config.default_reject_position as number | null,
      })),
      policy: compiled.policy ? {
        max_rejects: compiled.policy.max_rejects as number,
        reject_limit_prompt: compiled.policy.reject_limit_prompt as string,
        archive_agent_on_stage_deliver: compiled.policy.archive_agent_on_stage_deliver as number,
        archive_workspace_on_workflow_complete: compiled.policy.archive_workspace_on_workflow_complete as number,
        reuse_stage_agent: compiled.policy.reuse_stage_agent as number,
      } : null,
    });
    store.collaboration.insertActivity({
      id: newId("act"), task_id: taskId, actor_type: actor.kind, actor_name: actor.name, kind: options?.activityKind ?? "workflow_migrated", created_at: timestamp,
      body: options?.activityBody ?? activityText(compiled.summary),
    });
    return { task: store.tasks.getTask(taskId)!, stages: store.workflow.listTaskStages(taskId), changed: true };
  };
  if (store.inTransaction()) return run();
  return store.transaction(run);
}

function applyOps(task: TaskRow, original: TaskStageRow[], runs: StageRunRow[], ops: WorkflowPatchOp[]):
  { ok: true; stages: MutableStage[]; removed: TaskStageRow[]; policy: Policy | null; originalFuture: number } | { ok: false; issue: PatchIssue } {
  const zones = partitionTaskStages(task, original, runs);
  const zoneOf = new Map<string, Zone>();
  for (const stage of zones.delivered) zoneOf.set(stage.id, "delivered");
  for (const stage of zones.current) zoneOf.set(stage.id, "current");
  for (const stage of zones.future) zoneOf.set(stage.id, "future");
  let stages = original.map((stage) => mutableFromRow(stage, zoneOf.get(stage.id) ?? "future"));
  const removed: TaskStageRow[] = [];
  let policy: Policy | null = null;
  const prefix = [...zones.delivered, ...zones.current].map((stage) => stage.id);
  for (const op of ops) {
    if (op.op === "update_stage") {
      const stage = stages.find((item) => item.id === op.stageId);
      if (!stage) return { ok: false, issue: issue("bad_field", "要更新的阶段不存在。", "The stage to update does not exist.") };
      if (stage.zone === "delivered") return { ok: false, issue: issue("migration_stage_immutable", `已交付阶段「${stage.config.name}」不能修改。`, `Delivered stage “${stage.config.name}” is read-only.`, stage.id) };
      const rejected = assignFields(stage, op.fields);
      if (rejected) return { ok: false, issue: rejected };
    } else if (op.op === "remove_stage") {
      const stage = stages.find((item) => item.id === op.stageId);
      if (!stage) return { ok: false, issue: issue("bad_field", "要删除的阶段不存在。", "The stage to remove does not exist.") };
      if (stage.zone === "delivered") return { ok: false, issue: issue("migration_stage_immutable", `已交付阶段「${stage.config.name}」不能删除。`, `Delivered stage “${stage.config.name}” cannot be removed.`, stage.id) };
      if (stage.zone === "current") return { ok: false, issue: issue("migration_current_stage_protected", `当前阶段「${stage.config.name}」不能删除。`, `Current stage “${stage.config.name}” cannot be removed.`, stage.id) };
      const origin = stage.origin;
      if (origin) removed.push(origin);
      stages = stages.filter((item) => item.id !== stage.id);
    } else if (op.op === "insert_stage") {
      const start = futureStart(stages);
      if (!Number.isInteger(op.at) || op.at < start || op.at > stages.length) {
        return { ok: false, issue: issue("migration_current_stage_protected", "不能把阶段插入已交付阶段或当前阶段之前。", "A stage cannot be inserted before delivered stages or the current stage.") };
      }
      const id = op.id ?? newId("tstg");
      if (stages.some((item) => item.id === id) || removed.some((item) => item.id === id)) {
        return { ok: false, issue: issue("bad_field", "新阶段 id 与已有阶段冲突。", "The new stage id collides with an existing stage.") };
      }
      const { kind: _kind, ...insertedFields } = op.stage;
      const created = blankStage(id, op.stage.kind, op.sourceStageId ?? null);
      const rejected = assignFields(created, insertedFields);
      if (rejected) return { ok: false, issue: rejected };
      if (!String(created.config.name ?? "").trim()) return { ok: false, issue: issue("bad_field", "新阶段需要名称。", "A new stage needs a name.") };
      stages.splice(op.at, 0, created);
    } else if (op.op === "reorder_stages") {
      const future = stages.filter((stage) => stage.zone === "future");
      if (op.stageIds.length !== future.length || new Set(op.stageIds).size !== op.stageIds.length) {
        return { ok: false, issue: issue("bad_field", "重排必须是未开始阶段的一个排列。", "Reorder must be a permutation of the not-yet-started stages.") };
      }
      const byId = new Map(future.map((stage) => [stage.id, stage]));
      const ordered: MutableStage[] = [];
      for (const id of op.stageIds) {
        const stage = byId.get(id);
        if (!stage) {
          const known = stages.find((item) => item.id === id);
          if (known?.zone === "delivered") return { ok: false, issue: issue("migration_stage_immutable", `已交付阶段「${known.config.name}」不能移位。`, `Delivered stage “${known.config.name}” cannot be moved.`, id) };
          if (known?.zone === "current") return { ok: false, issue: issue("migration_current_stage_protected", `当前阶段「${known.config.name}」不能移位。`, `Current stage “${known.config.name}” cannot be moved.`, id) };
          return { ok: false, issue: issue("bad_field", "重排引用了未知阶段。", "Reorder names a stage that is not in the future zone.") };
        }
        ordered.push(stage);
      }
      stages = [...stages.filter((stage) => stage.zone !== "future"), ...ordered];
    } else if (op.op === "update_policy") {
      const updated: Policy = { ...(policy ?? policyOf(task)) };
      const rejected = assignPolicy(updated, op);
      if (rejected) return { ok: false, issue: rejected };
      policy = updated;
    } else {
      return { ok: false, issue: issue("bad_field", "未知的流程补丁操作。", "Unknown workflow patch operation.") };
    }
  }
  if (stages.slice(0, prefix.length).some((stage, index) => stage.id !== prefix[index])) {
    return { ok: false, issue: issue("migration_current_stage_protected", "已交付阶段和当前阶段的顺序不能改变。", "Delivered stages and the current stage must keep their order.") };
  }
  const oldAt = new Map(original.map((stage) => [stage.position, stage.id]));
  const at = new Map(stages.map((stage, index) => [stage.id, index]));
  for (const stage of stages) {
    const self = at.get(stage.id)!;
    if (stage.explicitReject) {
      const value = stage.config.default_reject_position;
      if (value != null && (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value >= self)) {
        return { ok: false, issue: issue("bad_field", `阶段「${stage.config.name}」的默认打回目标必须是更早的阶段。`, `Stage “${stage.config.name}” must send back to an earlier stage.`, stage.id) };
      }
      continue;
    }
    if (!stage.origin || stage.origin.default_reject_position == null) {
      stage.config.default_reject_position = null;
      continue;
    }
    const targetId = oldAt.get(stage.origin.default_reject_position);
    const target = targetId == null ? undefined : at.get(targetId);
    stage.config.default_reject_position = target != null && target < self ? target : null;
  }
  return { ok: true, stages, removed, policy: policy && policyChanged(task, policy) ? policy : null, originalFuture: zones.future.length };
}

function remainingIssue(task: TaskRow, original: TaskStageRow[], next: MutableStage[], originalFuture: number): PatchIssue | null {
  if (!next.length) return issue("migration_no_remaining_stage", "变更后至少要保留一个阶段，不能直接结单。", "At least one stage must remain. The patch cannot complete the task.");
  const current = original.find((stage) => stage.id === task.current_stage_id);
  const nextFuture = next.filter((stage) => stage.zone === "future").length;
  if (current?.status === "delivered" && originalFuture > 0 && nextFuture === 0) {
    return issue("migration_no_remaining_stage", "已交付暂停之后至少要保留一个未开始阶段，不能直接结单。", "A paused delivered stage must keep at least one pending stage. The patch cannot complete the task.");
  }
  return null;
}

function unlockIssue(store: FolioStore, taskId: string, removed: TaskStageRow[]): PatchIssue | null {
  if (!removed.length) return null;
  const removedIds = new Set(removed.map((stage) => stage.id));
  for (const link of store.tasks.listTaskLinks(taskId)) {
    if (link.source_task_id !== taskId || link.relation !== "blocks" || !link.unlock_stage_id || !removedIds.has(link.unlock_stage_id)) continue;
    const stage = removed.find((item) => item.id === link.unlock_stage_id);
    const target = store.tasks.getTask(link.target_task_id);
    const title = target?.title ?? link.target_task_id;
    return issue("migration_unlock_stage_broken", `不能删除阶段「${stage?.name ?? link.unlock_stage_id}」：下游任务「${title}」靠它解锁。`,
      `Stage “${stage?.name ?? link.unlock_stage_id}” cannot be removed. Downstream task “${title}” unlocks on it.`, link.unlock_stage_id);
  }
  return null;
}

function workspaceIssue(store: FolioStore, task: TaskRow, project: ProjectRow | null, original: TaskStageRow[], runs: StageRunRow[], next: MutableStage[]): PatchIssue | null {
  if (!effectiveWorktreeEnabled(task, project)) return null;
  const zones = partitionTaskStages(task, original, runs);
  const zoneOf = new Map<string, Zone>();
  for (const stage of zones.delivered) zoneOf.set(stage.id, "delivered");
  for (const stage of zones.current) zoneOf.set(stage.id, "current");
  for (const stage of zones.future) zoneOf.set(stage.id, "future");
  const before = workspaceViolations(store, project, original.map((stage) => mutableFromRow(stage, zoneOf.get(stage.id) ?? "future")), runs);
  const after = workspaceViolations(store, project, next, runs);
  const known = new Set(before.map(signature));
  return after.find((item) => !known.has(signature(item))) ?? null;
}

function workspaceViolations(store: FolioStore, project: ProjectRow | null, stages: MutableStage[], runs: StageRunRow[]): PatchIssue[] {
  const found: PatchIssue[] = [];
  for (const stage of stages) {
    if (stage.config.kind !== "agent" && stage.config.isolate_workspace === 1) {
      found.push(issue("migration_workspace_broken", `阶段「${stage.config.name}」不是 Agent，不能作为 worktree 宿主。`, `Stage “${stage.config.name}” is not an Agent stage and cannot own a worktree.`, stage.id));
    }
  }
  const hosts = new Map<string, string>();
  for (const stage of stages) {
    const source = creationRun(stage, runs);
    if ((stage.zone === "delivered" || stage.zone === "current") && stage.origin?.isolate_workspace === 1 && stage.origin.kind === "agent" && source && stage.config.isolate_workspace !== 1) {
      found.push(issue("migration_workspace_broken", `已有 worktree 的阶段「${stage.config.name}」不能取消宿主。`, `Stage “${stage.config.name}” already has a worktree and must stay the host.`, stage.id));
    }
    if (stage.config.kind !== "agent" || stage.config.isolate_workspace !== 1) continue;
    const key = isolationGroupKey(resolvedConnection(stage, project), resolvedDirectory(stage, project));
    if (hosts.has(key)) found.push(issue("migration_workspace_broken", `阶段「${stage.config.name}」与同组另一个阶段同时声明了独立 worktree。`, `Stage “${stage.config.name}” declares another worktree in a group that already has one.`, stage.id));
    else hosts.set(key, stage.id);
    if ((stage.zone === "delivered" || stage.zone === "current") && stage.origin?.isolate_workspace === 1 && source) {
      const connection = connectionOf(store, resolvedConnection(stage, project));
      const reason = workspaceConflict(source, connection, typeof stage.config.cwd === "string" && stage.config.cwd ? stage.config.cwd : null);
      if (reason) found.push(issue("migration_workspace_broken", `已有 worktree 的阶段「${stage.config.name}」不能改成不兼容的宿主：${reason.zh}`, `Stage “${stage.config.name}” already has a worktree and cannot move to an incompatible host: ${reason.en}`, stage.id));
    }
  }
  const roles = isolationRoles(stages.map((stage, position) => ({
    position, kind: connectionOf(store, resolvedConnection(stage, project))?.driver_type === "webhook" ? "human_only" : stage.config.kind as StageKind,
    isolateWorkspace: stage.config.isolate_workspace === 1,
    groupKey: isolationGroupKey(resolvedConnection(stage, project), resolvedDirectory(stage, project)),
  })));
  for (const [position, role] of roles) {
    if (role.role !== "follower") continue;
    const follower = stages[position];
    const owner = stages[role.ownerPosition];
    if (!follower || !owner || follower.zone === "delivered") continue;
    const source = creationRun(owner, runs);
    if (owner.status === "skipped" && !source) continue;
    if (owner.zone !== "delivered" && owner.status !== "delivered") continue;
    const connection = connectionOf(store, resolvedConnection(owner, project));
    const explicit = (typeof owner.config.cwd === "string" && owner.config.cwd) || (typeof follower.config.cwd === "string" && follower.config.cwd) || null;
    const reason = workspaceConflict(source, connection, explicit);
    if (reason) found.push(issue("migration_workspace_broken", `未开始阶段「${follower.config.name}」要复用已交付阶段「${owner.config.name}」的 worktree，但${reason.zh}。`, `Pending stage “${follower.config.name}” needs the worktree from delivered stage “${owner.config.name}”, but ${reason.en}.`, follower.id));
  }
  return found;
}

function isReusableWorkspaceRun(run: StageRunRow): boolean {
  return Boolean(run.paseo_workspace_id) && (run.workspace_created_by_folio === 1 || run.external_session === 1);
}

function creationRun(stage: MutableStage, runs: StageRunRow[]): StageRunRow | undefined {
  const created = runs.find((run) => run.task_stage_id === stage.id && isReusableWorkspaceRun(run));
  if (created) return created;
  const carried = stage.origin?.carried_workspace_run_id;
  return carried ? runs.find((run) => run.id === carried && isReusableWorkspaceRun(run)) : undefined;
}

function workspaceConflict(source: StageRunRow | undefined, connection: ConnectionRow | null, explicitCwd: string | null): { zh: string; en: string } | null {
  if (!source) return { zh: "没有可复用的工作区记录", en: "there is no recorded Workspace to reuse" };
  if (!sameEndpoint(source, connection)) return { zh: "宿主或连接端点与原 worktree 不同", en: "the host or endpoint differs from the original worktree" };
  const originCwd = workspaceOriginCwd(source);
  if (explicitCwd && !(source.external_session === 1 && !originCwd) && isolationGroupKey(null, explicitCwd) !== isolationGroupKey(null, originCwd)) {
    return originCwd
      ? { zh: `明确指定的目录「${explicitCwd}」与原 worktree 的来源目录「${originCwd}」不同`, en: `the explicitly configured directory “${explicitCwd}” differs from the original worktree’s source directory “${originCwd}”` }
      : { zh: `无法证实原 worktree 来自明确指定的目录「${explicitCwd}」`, en: `the original worktree cannot be verified as coming from the explicitly configured directory “${explicitCwd}”` };
  }
  return null;
}

function summarize(original: TaskStageRow[], next: MutableStage[], policy: Policy | null, task: TaskRow): WorkflowPatchSummary {
  const originalIds = original.map((stage) => stage.id);
  const nextIds = next.map((stage) => stage.id);
  const surviving = nextIds.filter((id) => originalIds.includes(id));
  const originalSurviving = originalIds.filter((id) => surviving.includes(id));
  const updatedStages = next.flatMap((stage) => {
    if (!stage.origin || stage.zone === "delivered") return [];
    const fields = Object.keys(changedColumns(stage)).filter((field) => field !== "default_reject_position" || stage.explicitReject);
    if (stage.origin.default_reject_position !== stage.config.default_reject_position && !fields.includes("default_reject_position")) fields.push("default_reject_position");
    if (!fields.length) return [];
    return [{ id: stage.id, name: String(stage.config.name), fields }];
  });
  const policies: WorkflowPatchSummary["policies"] = [];
  if (policy) {
    if (policy.max_rejects !== task.max_rejects) policies.push("maxRejects");
    if (policy.reject_limit_prompt !== task.reject_limit_prompt) policies.push("rejectLimitPrompt");
    if (policy.archive_agent_on_stage_deliver !== task.archive_agent_on_stage_deliver) policies.push("archiveAgentOnStageDeliver");
    if (policy.archive_workspace_on_workflow_complete !== task.archive_workspace_on_workflow_complete) policies.push("archiveWorkspaceOnWorkflowComplete");
    if (policy.reuse_stage_agent !== task.reuse_stage_agent) policies.push("reuseStageAgent");
  }
  return {
    updatedStages,
    insertedStages: next.filter((stage) => !stage.origin).map((stage) => ({ name: String(stage.config.name), kind: stage.config.kind as StageKind })),
    removedStages: original.filter((stage) => !nextIds.includes(stage.id)).map((stage) => ({ id: stage.id, name: stage.name })),
    reordered: surviving.some((id, index) => id !== originalSurviving[index]),
    policies,
  };
}

function changedColumns(stage: MutableStage): Partial<Config> {
  const values: Partial<Config> = {};
  if (!stage.origin) return values;
  for (const column of TASK_STAGE_CONFIG_COLUMNS) {
    if (column === "kind" || column === "default_reject_position") continue;
    if (stage.origin[column] !== stage.config[column]) values[column] = stage.config[column];
  }
  return values;
}

function activityText(summary: WorkflowPatchSummary): string {
  const labels: Record<WorkflowPatchSummary["policies"][number], string> = {
    maxRejects: "打回提示阈值", rejectLimitPrompt: "超限引导提示词", archiveAgentOnStageDeliver: "阶段交付后归档 Agent",
    archiveWorkspaceOnWorkflowComplete: "流程完成后归档工作区", reuseStageAgent: "优先复用同阶段 Agent",
  };
  const policy = summary.policies.length ? `策略变化：${summary.policies.map((key) => labels[key]).join("、")}。` : "策略不变。";
  const reorder = summary.reordered ? "已重排未开始阶段。" : "";
  return `Patch 迁移：更新 ${summary.updatedStages.length} 个阶段，新增 ${summary.insertedStages.length}，移除 ${summary.removedStages.length}。${reorder}${policy}已用打回次数不变。`;
}

function mutableFromRow(stage: TaskStageRow, zone: Zone): MutableStage {
  const config = {} as Config;
  for (const column of TASK_STAGE_CONFIG_COLUMNS) config[column] = stage[column] as Config[StageColumn];
  return { id: stage.id, zone, origin: stage, sourceStageId: stage.source_stage_id, status: stage.status, config, explicitReject: false, previousAgentStageId: stage.previous_agent_stage_id };
}

function blankStage(id: string, kind: StageKind, sourceStageId: string | null): MutableStage {
  return {
    id, zone: "future", origin: null, sourceStageId, status: "pending", explicitReject: false, previousAgentStageId: null,
    config: {
      name: "", kind, prompt_template: "", connection_id: null, cwd: null, provider: null, mode_id: null, thinking_option_id: null,
      model_candidates_json: "[]", isolate_workspace: 0, delay_seconds: null, timeout_seconds: null, timeout_escalation: null,
      wait_until: null, wait_until_time: null, wait_timezone: null, auto_advance: kind === "delay" ? 1 : 1, default_reject_position: null,
      allow_agent_edit_task: 0, allow_agent_spawn_tasks: 0, allow_agent_edit_future_stages: 0,
      allow_agent_submit_setup_proposal: 0,
      allow_agent_dispatch: 0,
      host_weight: null, resource_claims_json: "[]", role_id: null,
      shared_prompt_id: null, shared_prompt_name: null, shared_prompt_version: null, shared_prompt_content: null,
    },
  };
}

function assignFields(stage: MutableStage, fields: StageFieldPatch): PatchIssue | null {
  if ("kind" in fields) return issue("migration_kind_immutable", "不能原地修改阶段类型。", "A stage's type cannot be changed in place.", stage.id);
  const allowed = new Set<string>(allowedFields(stage.config.kind as StageKind));
  for (const [key, value] of Object.entries(fields)) {
    if (key === "role_id" && stage.config.kind !== "agent") {
      if (value != null) throw httpError(400, "bad_field", "stage_config.role_agent_only");
      continue;
    }
    if (key === "shared_prompt_id" && stage.config.kind !== "agent") {
      if (value != null) throw httpError(400, "bad_field", "stage_config.shared_prompt_agent_only");
      continue;
    }
    if (key === "host_weight" && stage.config.kind !== "agent") {
      if (value != null) throw httpError(400, "bad_field", "resource.claim_non_agent");
      continue;
    }
    if (key === "resource_claims_json" && stage.config.kind !== "agent") {
      if (value != null && value !== "[]") throw httpError(400, "bad_field", "resource.claim_non_agent");
      continue;
    }
    if (!allowed.has(key)) return issue("bad_field", `阶段「${stage.config.name || fields.name || stage.id}」不能修改 ${key}。`, `Stage “${stage.config.name || fields.name || stage.id}” cannot change ${key}.`, stage.id);
    if (key === "allow_agent_dispatch" && value === 1 && stage.config.kind !== "agent") {
      return issue("bad_field", "只有 Agent 阶段可以开启任务分发。", "Only an Agent stage can enable task dispatch.", stage.id);
    }
    const rejected = checkField(key, value);
    if (rejected) return rejected;
    stage.config[key as StageColumn] = value as Config[StageColumn];
    if (key === "default_reject_position") stage.explicitReject = true;
    if (key === "shared_prompt_id") stage.explicitPromptBinding = true;
  }
  if (stage.config.kind === "delay") stage.config.auto_advance = 1;
  return null;
}

function allowedFields(kind: StageKind): readonly string[] {
  if (kind === "agent") return [...COMMON_FIELDS, ...AGENT_FIELDS];
  if (kind === "delay") return [...COMMON_FIELDS, ...DELAY_FIELDS];
  return COMMON_FIELDS;
}

function checkField(key: string, value: unknown): PatchIssue | null {
  if (key === "name") {
    if (typeof value !== "string" || !value.trim() || value.length > 80) return issue("bad_field", "阶段名需要是 1 到 80 个字符。", "A stage name must be 1 to 80 characters.");
  } else if (key === "prompt_template") {
    if (typeof value !== "string") return issue("bad_field", "阶段说明不是文字。", "The stage prompt is not text.");
  } else if (key === "auto_advance" || key === "allow_agent_edit_task" || key === "allow_agent_spawn_tasks" || key === "allow_agent_edit_future_stages" || key === "allow_agent_submit_setup_proposal" || key === "allow_agent_dispatch" || key === "isolate_workspace") {
    if (value !== 0 && value !== 1) return issue("bad_field", `${key} 需要是 0 或 1。`, `${key} must be 0 or 1.`);
  } else if (key === "default_reject_position" || key === "delay_seconds" || key === "timeout_seconds") {
    if (value != null && (typeof value !== "number" || !Number.isInteger(value) || value < 0)) return issue("bad_field", `${key} 需要是非负整数或空。`, `${key} must be a non-negative integer or empty.`);
  } else if (key === "timeout_escalation") {
    if (value != null && value !== "inbox" && value !== "inbox_and_notify") return issue("bad_field", "超时升级方式无效。", "The timeout escalation mode is invalid.");
  } else if (key === "host_weight") {
    if (value != null && !isHostWeight(value)) {
      return issue("bad_field", "宿主机权重只能是 0、1、2 或 3，或留空。", "Host weight must be 0, 1, 2, 3, or empty.");
    }
  } else if (key === "resource_claims_json") {
    if (typeof value !== "string" || !parseResourceClaimsJson(value).ok) {
      return issue("bad_field", "资源池占用声明格式无效。", "Resource claims JSON is invalid.");
    }
  } else if (typeof value !== "string" && value != null) {
    return issue("bad_field", `${key} 需要是文字或空。`, `${key} must be text or empty.`);
  }
  return null;
}

function policyOf(task: TaskRow): Policy {
  return {
    max_rejects: task.max_rejects,
    reject_limit_prompt: task.reject_limit_prompt,
    archive_agent_on_stage_deliver: task.archive_agent_on_stage_deliver,
    archive_workspace_on_workflow_complete: task.archive_workspace_on_workflow_complete,
    reuse_stage_agent: task.reuse_stage_agent,
  };
}

function assignPolicy(policy: Policy, op: Extract<WorkflowPatchOp, { op: "update_policy" }>): PatchIssue | null {
  if (op.max_rejects !== undefined) {
    if (typeof op.max_rejects !== "number" || !Number.isInteger(op.max_rejects) || op.max_rejects < 1 || op.max_rejects > 20) {
      return issue("bad_field", "打回提示阈值必须是 1 到 20 的整数。", "The send-back threshold must be an integer from 1 to 20.");
    }
    policy.max_rejects = op.max_rejects;
  }
  if (op.reject_limit_prompt !== undefined) {
    if (typeof op.reject_limit_prompt !== "string" || op.reject_limit_prompt.length > MAX_REJECT_LIMIT_PROMPT) {
      return issue("bad_field", "超限引导提示词太长或不是文字。", "The send-back guidance is too long or not text.");
    }
    policy.reject_limit_prompt = op.reject_limit_prompt;
  }
  for (const key of ["archive_agent_on_stage_deliver", "archive_workspace_on_workflow_complete", "reuse_stage_agent"] as const) {
    const value = op[key];
    if (value === undefined) continue;
    if (value !== 0 && value !== 1) return issue("bad_field", `${key} 需要是 0 或 1。`, `${key} must be 0 or 1.`);
    policy[key] = value;
  }
  return null;
}

function policyChanged(task: TaskRow, policy: Policy): boolean {
  const current = policyOf(task);
  return POLICY_KEYS.some((key) => current[key] !== policy[key]);
}

function futureStart(stages: MutableStage[]): number {
  const index = stages.findIndex((stage) => stage.zone === "future");
  return index < 0 ? stages.length : index;
}

function positionOf(stages: MutableStage[], id: string): number {
  return stages.findIndex((stage) => stage.id === id);
}

function resolvedConnection(stage: MutableStage, project: ProjectRow | null): string | null {
  return (typeof stage.config.connection_id === "string" && stage.config.connection_id) || project?.default_connection_id || null;
}

function resolvedDirectory(stage: MutableStage, project: ProjectRow | null): string | null {
  return (typeof stage.config.cwd === "string" && stage.config.cwd) || project?.default_cwd || null;
}

function connectionOf(store: FolioStore, id: string | null): ConnectionRow | null {
  return id ? store.connections.getConnection(id) : null;
}

function signature(item: PatchIssue): string {
  return `${item.code}\0${item.stageId ?? ""}\0${item.en}`;
}

export function isolationField(name: string): boolean {
  return ISOLATION_FIELDS[name] === true;
}

const MAX_DELAY_SECONDS = 365 * 86400;

function delayScheduleIssue(stage: MutableStage): PatchIssue | null {
  if (stage.config.kind !== "delay") return null;
  const seconds = typeof stage.config.delay_seconds === "number" ? stage.config.delay_seconds : null;
  const until = textOrNull(stage.config.wait_until);
  const time = textOrNull(stage.config.wait_until_time);
  const zone = textOrNull(stage.config.wait_timezone);
  const name = String(stage.config.name || stage.id);
  const selected = [seconds != null, until != null, time != null].filter(Boolean).length;
  if (zone && !time) {
    return issue("bad_field", `定时阶段「${name}」的时区只能和每日时刻一起使用。`, `Delay stage “${name}” can set a timezone only with a daily time.`, stage.id);
  }
  if (selected !== 1) {
    return issue("bad_field", `定时阶段「${name}」必须且只能设置一种等待方式。`, `Delay stage “${name}” must set exactly one wait rule.`, stage.id);
  }
  if (seconds != null && (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_DELAY_SECONDS)) {
    return issue("bad_field", `定时阶段「${name}」的相对延时必须是 1 到 365 天的整数秒。`, `Delay stage “${name}” needs a relative delay from 1 second through 365 days.`, stage.id);
  }
  if (until && !canonicalWaitUntil(until)) {
    return issue("bad_field", `定时阶段「${name}」的固定时间点必须是带时区的 ISO-8601。`, `Delay stage “${name}” needs a timezone-qualified ISO-8601 instant.`, stage.id);
  }
  if (time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    return issue("bad_field", `定时阶段「${name}」的每日时刻必须是 HH:mm。`, `Delay stage “${name}” needs a daily time as HH:mm.`, stage.id);
  }
  if (time && zone) {
    try {
      new Intl.DateTimeFormat(undefined, { timeZone: zone });
    } catch {
      return issue("bad_field", `定时阶段「${name}」的时区无效。`, `Delay stage “${name}” has an invalid timezone.`, stage.id);
    }
  }
  return null;
}

function envStageFromMutable(stage: MutableStage, position: number): StageEnvLike {
  const stringOrNull = (value: string | number | null) => (typeof value === "string" ? value : null);
  return {
    id: stage.id,
    position,
    name: String(stage.config.name ?? ""),
    kind: String(stage.config.kind),
    status: stage.status,
    connection_id: stringOrNull(stage.config.connection_id),
    cwd: stringOrNull(stage.config.cwd),
    provider: stringOrNull(stage.config.provider),
    mode_id: stringOrNull(stage.config.mode_id),
    thinking_option_id: stringOrNull(stage.config.thinking_option_id),
    model_candidates_json: typeof stage.config.model_candidates_json === "string" ? stage.config.model_candidates_json : "[]",
    isolate_workspace: stage.config.isolate_workspace === 1 ? 1 : 0,
    carried_workspace_run_id: stage.origin?.carried_workspace_run_id ?? null,
  };
}

function textOrNull(value: string | number | null): string | null {
  return typeof value === "string" && value ? value : null;
}

function canonicalWaitUntil(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-](\d{2}):(\d{2}))$/.exec(value.trim());
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = match[7] ? Number(match[7].padEnd(3, "0")) : 0;
  const zone = match[8] ?? "";
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return false;
  let offsetMinutes = 0;
  if (zone !== "Z") {
    const sign = zone.startsWith("-") ? -1 : 1;
    const zoneHour = Number(match[9]);
    const zoneMinute = Number(match[10]);
    if (zoneHour > 23 || zoneMinute > 59) return false;
    offsetMinutes = sign * (zoneHour * 60 + zoneMinute);
  }
  const utc = Date.UTC(year, month - 1, day, hour, minute, second, fraction) - offsetMinutes * 60_000;
  const civil = new Date(utc + offsetMinutes * 60_000);
  return civil.getUTCFullYear() === year
    && civil.getUTCMonth() === month - 1
    && civil.getUTCDate() === day
    && civil.getUTCHours() === hour
    && civil.getUTCMinutes() === minute
    && civil.getUTCSeconds() === second;
}
