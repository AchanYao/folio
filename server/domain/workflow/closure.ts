import type { BlockedDependent, CloseRemoteNotice, CloseTaskResult } from "@shared/types.js";
import { HttpError } from "../../errors.js";
import { emitFolioEvent } from "../../events/bus.js";
import type { DeskStore } from "../../store/index.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import type { TaskRow } from "../../store/tasks.js";
import { isTaskClosed } from "../task-closure.js";
import {
  isBlockSatisfied,
  OPEN_RUN_STATUS,
  recordActivity,
  requireTask,
  type WorkflowActor,
  workflowAlreadyDone,
} from "./rules.js";

// Closing a task. The preview answers "what will this do to the remote agent and
// the dependents" without writing; closeTask re-answers it inside the transaction
// that cancels the runs. Everything remote happens after that commit.

export type ClosureHost = {
  stamp(): string;
  captureCachedUsage(run: StageRunRow): void;
  advanceTurnGeneration(runId: string): void;
  forgetRun(runId: string): void;
  enqueueClose(taskId: string): void;
  flushReadyWaits(): Promise<void>;
  drainWaitingSlots(projectId: string, options?: { deferRemote?: boolean }): Promise<void>;
};

export type ClosureDeps = { store: DeskStore; host: ClosureHost };

export class Closure {
  constructor(private readonly deps: ClosureDeps) {}

  private get store(): DeskStore {
    return this.deps.store;
  }

  closePreview(task: TaskRow, runs = this.store.runs.listStageRuns(task.id)): Pick<CloseTaskResult, "remoteNotice" | "blockedDependents"> {
    const closed = isTaskClosed(task);
    const candidates = runs.filter((run) => closed ? run.status === "canceled" && run.finished_at === task.closed_at : OPEN_RUN_STATUS[run.status]);
    return { remoteNotice: this.closeRemoteNotice(task, candidates), blockedDependents: this.blockedDependents(task.id) };
  }

  private closeRemoteNotice(task: TaskRow, runs: StageRunRow[]): CloseRemoteNotice {
    const agents = runs.filter((run) => run.kind === "agent" && (run.paseo_agent_id || run.spawn_nonce));
    const run = agents.find((row) => row.id === task.current_run_id) ?? agents.at(-1);
    return {
      hadActiveAgent: run !== undefined,
      agentId: run?.paseo_agent_id ?? null,
      hostName: run?.connection_id ? this.store.connections.getConnection(run.connection_id)?.name ?? null : null,
      remoteStopped: false,
      workspaceArchiveOnClose: isTaskClosed(task)
        ? this.store.collaboration.hasActivity(task.id, `act_close_archive_${task.id}`, "task_closed")
        : task.archive_workspace_on_workflow_complete === 1,
    };
  }

  private blockedDependents(taskId: string): BlockedDependent[] {
    return this.store.tasks.listTaskLinks(taskId).flatMap((link) => {
      if (link.source_task_id !== taskId || isBlockSatisfied(this.store, link)) return [];
      const target = this.store.tasks.getTask(link.target_task_id);
      return target ? [{ taskId: target.id, title: target.title, status: target.status, workflowState: target.workflow_state,
        unlockStageName: link.unlock_stage_id ? this.store.workflow.getTaskStage(link.unlock_stage_id)?.name ?? null : null }] : [];
    });
  }

  async closeTask(taskId: string, actor: WorkflowActor, input: Record<string, unknown>): Promise<Omit<CloseTaskResult, "task"> & { task: TaskRow }> {
    if (actor.kind !== "human" && (actor.kind !== "agent" || actor.allowWorkflowAdmin !== true || actor.stageRunId)) {
      throw new HttpError(403, "forbidden", "只有负责人或管理令牌可以关闭任务。");
    }
    const reason = typeof input.reason === "string" ? input.reason.trim() : "";
    if (!reason || reason.length > 4000) throw new HttpError(400, "bad_field", "关闭原因须为 1–4000 字符。");
    const expected = input.expectedRunId;
    if (expected !== undefined && expected !== null && (typeof expected !== "string" || !expected.trim() || expected.length > 120)) {
      throw new HttpError(400, "bad_field", "expectedRunId 必须是运行 ID 或 null。");
    }
    const store = this.store;
    const now = this.deps.host.stamp();
    const result = store.transaction(() => {
      const task = requireTask(store, taskId);
      if (isTaskClosed(task)) throw new HttpError(409, "already_closed", "任务已关闭。");
      if (workflowAlreadyDone(task)) throw new HttpError(409, "already_done", "任务已经验收。");
      if (expected === undefined && store.workflow.taskHasStages(taskId)) {
        throw new HttpError(400, "expected_run_required", "请传入当前运行节点 expectedRunId 以防止并发误操作。");
      }
      if ((task.current_run_id ?? null) !== (expected ?? null)) {
        throw new HttpError(409, "stale_run", "这次运行已经不是当前阶段。");
      }
      const runs = store.runs.listStageRuns(taskId).filter((run) => OPEN_RUN_STATUS[run.status]);
      const remoteNotice = this.closeRemoteNotice(task, runs);
      const blockedDependents = this.blockedDependents(taskId);
      for (const run of runs) {
        this.deps.host.captureCachedUsage(run);
        store.runs.updateStageRun(run.id, {
          status: "canceled", finished_at: now, updated_at: now, auto_reject_parked: 0,
          paseo_unreachable_at: null, paseo_unreachable_reason: null, pending_switch_json: null, reuse_baseline_json: null,
        });
      }
      store.auth.revokeTaskRunTokens(taskId, now);
      store.workflow.cancelActiveStageWaits(taskId, now);
      const stage = task.current_stage_id ? store.workflow.getActiveTaskStage(task.current_stage_id) : null;
      if (stage?.status === "active") store.workflow.updateTaskStage(stage.id, { status: "skipped", updated_at: now });
      store.tasks.updateTask(taskId, {
        status: "closed", workflow_state: "closed", current_run_id: null, closed_at: now, closed_by: actor.name, close_reason: reason, updated_at: now,
      });
      store.workflow.appendTaskEvent({
        type: "task.closed",
        taskId,
        projectId: task.project_id,
        stageId: stage?.id ?? task.current_stage_id,
        stageRunId: null,
        at: now,
        payload: { closeReason: reason },
      });
      const notice = remoteNotice.workspaceArchiveOnClose
        ? "已按设置请求检查本任务新建的专属 Workspace 是否可归档。归档可能一并收起其中的 Agent 与终端；结果以活动记录为准。"
        : remoteNotice.hadActiveAgent ? "外部 Paseo Agent 未自动停止。" : "";
      // Mark this closure so historical closed tasks with the same policy do not claim a check was requested.
      recordActivity(store, taskId, actor, "task_closed", notice ? `${reason}\n\n${notice}` : reason, now,
        remoteNotice.workspaceArchiveOnClose ? `act_close_archive_${taskId}` : undefined);
      store.events.closePendingExternalStarts(taskId);
      return { task: requireTask(store, taskId), canceledRunIds: runs.map((run) => run.id), remoteNotice, blockedDependents };
    });
    for (const runId of result.canceledRunIds) {
      this.deps.host.advanceTurnGeneration(runId);
      this.deps.host.forgetRun(runId);
    }
    this.deps.host.enqueueClose(taskId);
    emitFolioEvent({ type: "task.closed", taskId, at: now });
    await this.deps.host.flushReadyWaits();
    await this.deps.host.drainWaitingSlots(result.task.project_id, { deferRemote: true });
    return result;
  }
}