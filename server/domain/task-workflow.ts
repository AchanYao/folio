import type { WorkflowPatchSummary } from "@shared/types.js";
import { newId } from "../crypto.js";
import type { DeskStore } from "../store/index.js";
import type { TaskStageRow } from "../store/workflow.js";
import type { StageRunRow } from "../store/stage-runs.js";
import type { WorkflowStageInput } from "../store/templates.js";
import type { TaskRow } from "../store/tasks.js";
import { HttpError } from "../errors.js";
import {
  applyWorkflowPatch,
  tryCompileWorkflowPatch,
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
  | { kind: "admin"; name: string }
  | { kind: "run"; name: string; taskId: string; stageRunId: string; tokenId: string };

export function remapTemplatePatchOps(ops: WorkflowPatchOp[], templateToTask: Map<string, string>): WorkflowPatchOp[] {
  const mapped = (id: string, required: boolean): string => {
    const next = templateToTask.get(id);
    if (next) return next;
    if (!required) return id;
    throw new HttpError(400, "bad_field", "stagePatches 引用了模板里不存在的阶段。", undefined,
      "stagePatches names a stage that is not in the template.");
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
  store: DeskStore,
  taskId: string,
  request: ParsedWorkflowPatch,
  caller: PatchCaller,
): { task: TaskRow; stages: TaskStageRow[] } {
  const actor: PatchActor = { kind: "agent", name: caller.name };
  return store.transaction(() => {
    const task = store.tasks.getTask(taskId);
    if (!task) throw new HttpError(404, "not_found", "任务不存在。");
    if ((task.current_stage_id ?? null) !== request.expectedStageId || (task.current_run_id ?? null) !== request.expectedRunId) {
      throw new HttpError(409, "not_current", "流程已经变化，请重读后再修改。", undefined,
        "The workflow moved. Read it again before patching.");
    }
    if (caller.kind === "run") {
      if (caller.taskId !== taskId) throw new HttpError(403, "forbidden", "阶段令牌只能修改自己的任务。");
      assertOpenRun(store, taskId, caller.stageRunId, caller.tokenId);
      assertRunMayPatchFuture(store, task, caller.stageRunId, request.ops);
    }
    const beforeStages = store.workflow.listTaskStages(taskId);
    const compiled = tryCompileWorkflowPatch(store, taskId, request.ops);
    if (!compiled.ok) throw new HttpError(409, compiled.issue.code, compiled.issue.zh, undefined, compiled.issue.en);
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
    return { task: store.tasks.getTask(taskId)!, stages: store.workflow.listTaskStages(taskId) };
  });
}

function assertRunMayPatchFuture(store: DeskStore, task: TaskRow, stageRunId: string, ops: WorkflowPatchOp[]): void {
  const run = store.runs.getStageRun(stageRunId);
  const current = run ? store.workflow.getTaskStage(run.task_stage_id) : null;
  if (!current || current.task_id !== task.id || current.allow_agent_edit_future_stages !== 1) {
    throw new HttpError(403, "agent_edit_future_disabled", "当前阶段未允许 Agent 调整后续未开始阶段。", undefined,
      "This stage is not allowed to change later stages that have not started.");
  }
  const stages = store.workflow.listTaskStages(task.id);
  const runs = store.runs.listStageRuns(task.id);
  const byId = new Map(stages.map((stage) => [stage.id, stage]));
  const future = (stage: TaskStageRow | undefined): TaskStageRow => {
    if (!stage || stage.position <= current.position || stage.status !== "pending" || protectedStage(runs, stage.id)) {
      throw new HttpError(403, "future_stage_only", "阶段令牌只能调整当前阶段之后、尚未开始的阶段。", undefined,
        "A stage token can only change stages that have not started and come after the current stage.");
    }
    return stage;
  };
  for (const op of ops) {
    if (op.op === "update_policy") {
      throw new HttpError(403, "future_policy_forbidden", "阶段令牌不能修改任务级流程策略。", undefined,
        "A stage token cannot change task workflow policy.");
    }
    if (op.op === "update_stage") {
      const stage = future(byId.get(op.stageId));
      if (op.fields.allow_agent_edit_future_stages === 1) throw futureSpread();
      if (op.fields.allow_agent_submit_setup_proposal === 1) throw setupSpread();
      if (stage.auto_advance === 0 && op.fields.auto_advance === 1) {
        throw new HttpError(403, "future_human_gate", "不能把尚未开始阶段的自动推进从关闭改为开启。", undefined,
          "A stage token cannot turn on auto-advance for a later stage that currently waits.");
      }
      if (stage.kind === "human_only" && "kind" in op.fields) {
        throw new HttpError(403, "future_human_gate", "不能修改尚未开始的人工阶段类型。", undefined,
          "A stage token cannot change the type of a later human-only stage.");
      }
    } else if (op.op === "remove_stage") {
      const stage = future(byId.get(op.stageId));
      if (stage.kind === "human_only") {
        throw new HttpError(403, "future_human_gate", "不能删除尚未开始的人工阶段。", undefined,
          "A stage token cannot remove a later human-only stage.");
      }
    } else if (op.op === "insert_stage") {
      if (!Number.isInteger(op.at) || op.at <= current.position) {
        throw new HttpError(403, "future_stage_only", "阶段令牌只能在当前阶段之后插入阶段。", undefined,
          "A stage token can only insert stages after the current stage.");
      }
      if (op.stage.allow_agent_edit_future_stages === 1) throw futureSpread();
      if (op.stage.allow_agent_submit_setup_proposal === 1) throw setupSpread();
    } else if (op.op === "reorder_stages") {
      for (const id of op.stageIds) future(byId.get(id));
    }
  }
}

function futureSpread(): HttpError {
  return new HttpError(403, "future_permission_spread", "阶段令牌不能给后续阶段开启调整后续阶段的权限。", undefined,
    "A stage token cannot grant later stages permission to edit the workflow.");
}

function setupSpread(): HttpError {
  return new HttpError(403, "future_permission_spread", "阶段令牌不能给后续阶段开启提交初始化方案的权限。", undefined,
    "A stage token cannot grant later stages permission to submit a setup proposal.");
}

function protectedStage(runs: StageRunRow[], stageId: string): boolean {
  return runs.some((run) => run.task_stage_id === stageId && (OPEN_RUNS[run.status] === true || run.unreconciled_nonce != null || run.paseo_unreachable_at != null));
}

function assertOpenRun(store: DeskStore, taskId: string, stageRunId: string, tokenId: string): void {
  const token = store.auth.getRunToken(tokenId);
  const task = store.tasks.getTask(taskId);
  const run = store.runs.getStageRun(stageRunId);
  const open = run != null && OPEN_RUNS[run.status] === true;
  if (
    !token || token.revoked_at !== null || token.task_id !== taskId || token.stage_run_id !== stageRunId
    || !task || !run || run.task_id !== taskId || task.current_run_id !== run.id
  ) {
    throw new HttpError(401, "agent_auth", "令牌无效或已吊销。");
  }
  if (!open) throw new HttpError(409, "not_active", "这次运行已经结束。");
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

const AUDIT_HIDDEN: Record<string, true> = { prompt_template: true, connection_id: true, cwd: true };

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
