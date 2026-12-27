import type { TokenPermission } from "@shared/token-permissions.js";
import type { WorkflowPatchSummary } from "@shared/dto/workflow.js";
import { newId } from "../crypto.js";
import type { FolioStore } from "../store/index.js";
import type { TaskStageRow } from "../store/workflow.js";
import type { StageRunRow } from "../store/stage-runs.js";
import type { WorkflowStageInput } from "../store/templates.js";
import type { TaskRow } from "../store/tasks.js";
import { HttpError, httpError } from "../errors.js";
import { assertWorkflowTopologyPermissions, topologyAfterStage } from "../token-auth.js";
import { reconcileInboxNotificationTasks } from "./inbox-reconcile.js";
import { assertStageResourceWriteAuthority } from "./resource-pools/guards.js";
import {
  applyWorkflowPatch,
  tryCompileWorkflowPatch,
  validateWorkflowPatchResources,
  type PatchActor,
  type WorkflowPatchOp,
} from "./workflow-patch.js";

const OPEN_RUNS: Record<string, true> = { starting: true, running: true, waiting_human: true, waiting_timer: true, awaiting_delivery: true };

export type StartPolicy = {
  max_rejects?: number;
  reject_limit_prompt?: string;
  archive_agent_on_stage_deliver?: number;
  archive_workspace_on_workflow_complete?: number;
  reuse_stage_agent?: number;
};

export type StartCustomization =
  | { mode: "stages"; stages: WorkflowStageInput[]; policy: StartPolicy; reason: string | null }
  | { mode: "patches"; ops: WorkflowPatchOp[]; reason: string | null };

type ParsedWorkflowPatch = {
  ops: WorkflowPatchOp[];
  reason: string;
  expectedStageId: string | null;
  expectedRunId: string | null;
};

type PatchCaller =
  | { kind: "admin"; name: string; permissions?: ReadonlySet<TokenPermission> }
  | { kind: "run"; name: string; taskId: string; stageRunId: string; tokenId: string };

export function remapTemplatePatchOps(ops: WorkflowPatchOp[], templateToTask: Map<string, string>): WorkflowPatchOp[] {
  const mapped = (id: string, required: boolean): string => {
    const next = templateToTask.get(id);
    if (next) return next;
    if (!required) return id;
    throw httpError(400, "bad_field", "stage.patch_stage_missing");
  };
  return ops.map((op) => {
    if (op.op === "update_stage" || op.op === "remove_stage") return { ...op, stageId: mapped(op.stageId, true) };
    if (op.op === "reorder_stages") return { ...op, stageIds: op.stageIds.map((id) => mapped(id, false)) };
    if (op.op === "insert_stage" && op.sourceStageId) return { ...op, sourceStageId: mapped(op.sourceStageId, true) };
    return op;
  });
}

export function customStartActivity(input: {
  mode: "stages" | "patches";
  stageCount: number;
  reason: string | null;
  templateName?: string | null;
  summary?: string;
}): string {
  const lead = input.mode === "stages"
    ? `按自定义阶段启动，共 ${input.stageCount} 个阶段，已脱离模板同步。`
    : `基于模板「${input.templateName || "未命名"}」打补丁后启动，共 ${input.stageCount} 个阶段，已脱离模板同步。`;
  return [lead, input.summary ?? "", input.reason ? `原因：${input.reason}` : ""].filter(Boolean).join("");
}

export function patchTaskWorkflow(
  store: FolioStore,
  taskId: string,
  request: ParsedWorkflowPatch,
  caller: PatchCaller,
): { task: TaskRow; stages: TaskStageRow[] } {
  if (caller.kind === "run" && request.ops.some((op) =>
    (op.op === "update_stage" && Object.hasOwn(op.fields, "shared_prompt_id"))
    || (op.op === "insert_stage" && Object.hasOwn(op.stage, "shared_prompt_id")))) {
    throw httpError(403, "forbidden", "prompt_template.stage_token_forbidden");
  }
  const actor: PatchActor = { kind: "agent", name: caller.name };
  return store.transaction(() => {
    const task = store.tasks.getTask(taskId);
    if (!task) throw httpError(404, "not_found", "task.not_found");
    if ((task.current_stage_id ?? null) !== request.expectedStageId || (task.current_run_id ?? null) !== request.expectedRunId) {
      throw httpError(409, "not_current", "stage.workflow_moved");
    }
    if (task.current_stage_id && store.reviewBriefs?.getPendingBriefForTask(taskId, task.current_stage_id)) {
      const touchesCurrent = request.ops.some((op) =>
        (op.op === "update_stage" && op.stageId === task.current_stage_id)
        || (op.op === "remove_stage" && op.stageId === task.current_stage_id)
        || op.op === "update_policy",
      );
      if (touchesCurrent) throw httpError(409, "review_brief_pending", "review_brief.patch_blocked_by_pending");
    }
    if (caller.kind === "run") {
      if (caller.taskId !== taskId) throw httpError(403, "forbidden", "agent.stage_token_modify_own_task");
      assertOpenRun(store, taskId, caller.stageRunId, caller.tokenId);
      assertRunMayPatchFuture(store, task, caller.stageRunId, request.ops);
    }
    const beforeStages = store.workflow.listTaskStages(taskId);
    const compiled = tryCompileWorkflowPatch(store, taskId, request.ops, { skipResourceDbValidation: true });
    if (!compiled.ok) throw new HttpError(409, compiled.issue.code, compiled.issue.zh, undefined, compiled.issue.en);
    if (caller.kind === "admin" && caller.permissions) {
      assertWorkflowTopologyPermissions(caller.permissions, beforeStages, compiled.stages.map(topologyAfterStage));
    }
    assertStageResourceWriteAuthority(
      store,
      caller.kind === "run" ? { kind: "run" } : { kind: "agent", permissions: caller.permissions },
      { stages: beforeStages, projectId: task.project_id, resourceTemplateId: task.resource_template_id ?? null },
      {
        stages: compiled.stages.map((stage) => ({
          id: stage.id,
          kind: String(stage.config.kind),
          host_weight: (stage.config.host_weight as number | null | undefined) ?? null,
          resource_claims_json: typeof stage.config.resource_claims_json === "string" ? stage.config.resource_claims_json : "[]",
          allow_agent_dispatch: Number(stage.config.allow_agent_dispatch ?? 0),
        })),
        projectId: task.project_id,
        resourceTemplateId: task.resource_template_id ?? null,
      },
    );
    validateWorkflowPatchResources(store, request.ops, task.project_id);
    const detached = task.template_id != null;
    const body = patchActivityBody(compiled.summary, request.reason, request.ops, beforeStages, detached);
    const applied = applyWorkflowPatch(store, taskId, request.ops, actor, { activityBody: body, activityKind: "workflow_customized" });
    if (detached) {
      store.tasks.updateTask(taskId, { template_id: null, updated_at: new Date().toISOString() });
    }
    if (!applied.changed) {
      store.collaboration.insertActivity({
        id: newId("act"), task_id: taskId, actor_type: "agent", actor_name: caller.name, kind: "workflow_customized",
        body, created_at: new Date().toISOString(),
      });
    }
    if (caller.kind === "run") {
      store.collaboration.insertComment({
        id: newId("cmt"),
        task_id: taskId,
        stage_run_id: caller.stageRunId,
        actor_type: "agent",
        actor_name: caller.name,
        body: `调整了后续未开始阶段。\n原因：${request.reason}\n${changeLines(request.ops, beforeStages)}`,
        created_at: new Date().toISOString(),
      });
    }
    reconcileInboxNotificationTasks(store, [taskId], { includeDependents: true });
    return { task: store.tasks.getTask(taskId)!, stages: store.workflow.listTaskStages(taskId) };
  });
}

function assertRunMayPatchFuture(store: FolioStore, task: TaskRow, stageRunId: string, ops: WorkflowPatchOp[]): void {
  const run = store.runs.getStageRun(stageRunId);
  const current = run ? store.workflow.getTaskStage(run.task_stage_id) : null;
  if (!current || current.task_id !== task.id || current.allow_agent_edit_future_stages !== 1) {
    throw httpError(403, "agent_edit_future_disabled", "stage.future_edit_disabled");
  }
  const stages = store.workflow.listTaskStages(task.id);
  const runs = store.runs.listStageRuns(task.id);
  const byId = new Map(stages.map((stage) => [stage.id, stage]));
  const future = (stage: TaskStageRow | undefined): TaskStageRow => {
    if (!stage || stage.position <= current.position || stage.status !== "pending" || protectedStage(runs, stage.id)) {
      throw httpError(403, "future_stage_only", "stage.future_only");
    }
    return stage;
  };
  for (const op of ops) {
    if (op.op === "update_policy") {
      throw httpError(403, "future_policy_forbidden", "stage.future_policy_forbidden");
    }
    if (op.op === "update_stage") {
      const stage = future(byId.get(op.stageId));
      if (op.fields.allow_agent_edit_future_stages === 1) throw futureSpread();
      if (op.fields.allow_agent_submit_setup_proposal === 1) throw setupSpread();
      if (op.fields.allow_agent_dispatch === 1) throw dispatchSpread();
      if (stage.auto_advance === 0 && op.fields.auto_advance === 1) {
        throw httpError(403, "future_human_gate", "stage.future_auto_advance");
      }
      if (stage.kind === "human_only" && "kind" in op.fields) {
        throw httpError(403, "future_human_gate", "stage.future_kind_locked");
      }
    } else if (op.op === "remove_stage") {
      const stage = future(byId.get(op.stageId));
      if (stage.kind === "human_only") {
        throw httpError(403, "future_human_gate", "stage.future_human_delete");
      }
    } else if (op.op === "insert_stage") {
      if (!Number.isInteger(op.at) || op.at <= current.position) {
        throw httpError(403, "future_stage_only", "stage.future_insert_only");
      }
      if (op.stage.allow_agent_edit_future_stages === 1) throw futureSpread();
      if (op.stage.allow_agent_submit_setup_proposal === 1) throw setupSpread();
      if (op.stage.allow_agent_dispatch === 1) throw dispatchSpread();
    } else if (op.op === "reorder_stages") {
      for (const id of op.stageIds) future(byId.get(id));
    }
  }
}

function futureSpread(): HttpError {
  return httpError(403, "future_permission_spread", "stage.future_spread_edit");
}

function setupSpread(): HttpError {
  return httpError(403, "future_permission_spread", "stage.future_spread_setup");
}

function dispatchSpread(): HttpError {
  return httpError(403, "future_permission_spread", "stage.future_spread_dispatch");
}

function protectedStage(runs: StageRunRow[], stageId: string): boolean {
  return runs.some((run) => run.task_stage_id === stageId && (OPEN_RUNS[run.status] === true || run.unreconciled_nonce != null || run.paseo_unreachable_at != null));
}

function assertOpenRun(store: FolioStore, taskId: string, stageRunId: string, tokenId: string): void {
  const token = store.auth.getRunToken(tokenId);
  const task = store.tasks.getTask(taskId);
  const run = store.runs.getStageRun(stageRunId);
  const open = run != null && OPEN_RUNS[run.status] === true;
  if (
    !token || token.revoked_at !== null || token.task_id !== taskId || token.stage_run_id !== stageRunId
    || !task || !run || run.task_id !== taskId || task.current_run_id !== run.id
  ) {
    throw httpError(401, "agent_auth", "agent.token_invalid");
  }
  if (!open) throw httpError(409, "not_active", "workflow.run_ended");
}

function patchActivityBody(summary: WorkflowPatchSummary, reason: string, ops: WorkflowPatchOp[], stages: TaskStageRow[], detached: boolean): string {
  const lead = detached ? "已修改本任务流程，并脱离模板同步。" : "已修改本任务流程。";
  const structure = `更新 ${summary.updatedStages.length} 个阶段，新增 ${summary.insertedStages.length}，移除 ${summary.removedStages.length}${summary.reordered ? "，并重排了未开始阶段" : ""}。`;
  return [lead, structure, changeLines(ops, stages), `原因：${reason}`].filter(Boolean).join("\n");
}

function changeLines(ops: WorkflowPatchOp[], stages: TaskStageRow[]): string {
  const names = new Map(stages.map((stage) => [stage.id, stage.name]));
  return ops.map((op) => {
    if (op.op === "update_stage") {
      const fields = Object.entries(op.fields)
        .filter(([key]) => !AUDIT_HIDDEN[key])
        .map(([key, value]) => `${key}=${formatField(key, value)}`);
      return `更新「${names.get(op.stageId) ?? op.stageId}」：${fields.join("，") || "未公开配置"}`;
    }
    if (op.op === "remove_stage") return `移除「${names.get(op.stageId) ?? op.stageId}」`;
    if (op.op === "insert_stage") return `在位置 ${op.at} 插入「${op.stage.name}」（${op.stage.kind}）${modelClause(op.stage.model_candidates_json)}`;
    if (op.op === "reorder_stages") return `重排未开始阶段：${op.stageIds.map((id) => names.get(id) ?? id).join(" → ")}`;
    return "更新任务策略";
  }).join("\n");
}

const AUDIT_HIDDEN: Record<string, true> = {
  prompt_template: true,
  connection_id: true,
  cwd: true,
  host_weight: true,
  resource_claims_json: true,
};

function modelClause(value: unknown): string {
  if (typeof value !== "string" || !value || value === "[]") return "";
  const text = formatField("model_candidates_json", value);
  if (!text || text === "未配置") return "";
  return `，模型 ${text}`;
}

function formatField(key: string, value: unknown): string {
  if (key === "model_candidates_json" && typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as Array<{ provider?: string; modeId?: string | null; thinkingOptionId?: string | null }>;
      if (!parsed.length) return "未配置";
      return parsed.map((item) => [item.provider, item.modeId, item.thinkingOptionId].filter((part) => part).join(" / ")).join(" → ");
    } catch {
      return value;
    }
  }
  if (value == null || value === "") return "空";
  return String(value);
}
