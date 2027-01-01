import type { BlockedDependent, CloseRemoteNotice, CloseTaskResult } from "@shared/dto/task.js";
import { httpError } from "../../errors.js";
import { emitFolioEvent } from "../../events/bus.js";
import type { FolioStore } from "../../store/index.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import type { TaskRow } from "../../store/tasks.js";
import { isTaskClosed } from "../task-closure.js";
import { reconcileInboxNotificationTasks } from "../inbox-reconcile.js";
import { clearTerminalStagePrompt } from "./stage-prompt.js";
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

export type ExternalSessionLabelClear = {
  taskId: string;
  connectionId: string;
  agentId: string;
  endpointGeneration: number;
};

export type ClosureHost = {
  stamp(): string;
  track?(work: Promise<void>): void;
  captureCachedUsage(run: StageRunRow): void;
  advanceTurnGeneration(runId: string): void;
  forgetRun(runId: string): void;
  enqueueClose(taskId: string): void;
  clearExternalSessionLabel?(input: ExternalSessionLabelClear): Promise<void>;
  flushReadyWaits(options?: { deferRemote?: boolean }): Promise<void>;
  drainWaitingSlots(projectId: string, options?: { deferRemote?: boolean }): Promise<void>;
};

export type ClosureDeps = { store: FolioStore; host: ClosureHost };

export class Closure {
  constructor(private readonly deps: ClosureDeps) {}

  private get store(): FolioStore {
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
      throw httpError(403, "forbidden", "workflow.close_token_forbidden");
    }
    const reason = typeof input.reason === "string" ? input.reason.trim() : "";
    if (!reason || reason.length > 4000) throw httpError(400, "bad_field", "workflow.close_reason_invalid");
    const expected = input.expectedRunId;
    if (expected !== undefined && expected !== null && (typeof expected !== "string" || !expected.trim() || expected.length > 120)) {
      throw httpError(400, "bad_field", "workflow.close_expected_run_invalid");
    }
    const store = this.store;
    const now = this.deps.host.stamp();
    const result = store.transaction(() => {
      const task = requireTask(store, taskId);
      if (isTaskClosed(task)) throw httpError(409, "already_closed", "workflow.already_closed");
      if (workflowAlreadyDone(task)) throw httpError(409, "already_done", "workflow.already_done");
      if (expected === undefined && store.workflow.taskHasStages(taskId)) {
        throw httpError(400, "expected_run_required", "task.expected_run_required");
      }
      if ((task.current_run_id ?? null) !== (expected ?? null)) {
        throw httpError(409, "stale_run", "workflow.run_not_current");
      }
      const runs = store.runs.listStageRuns(taskId).filter((run) => OPEN_RUN_STATUS[run.status]);
      const remoteNotice = this.closeRemoteNotice(task, runs);
      const blockedDependents = this.blockedDependents(taskId);
      for (const run of runs) {
        this.deps.host.captureCachedUsage(run);
        clearTerminalStagePrompt(store, run);
        store.runs.updateStageRun(run.id, {
          status: "canceled", finished_at: now, updated_at: now, auto_reject_parked: 0,
          paseo_unreachable_at: null, paseo_unreachable_reason: null, pending_switch_json: null, reuse_baseline_json: null, resource_resume_json: null,
        });
      }
      store.auth.revokeTaskRunTokens(taskId, now);
      store.workflow.cancelActiveStageWaits(taskId, now);
      store.reviewBriefs.supersedeAllLiveBriefsForTask(taskId, now, actor.name);
      const stage = task.current_stage_id ? store.workflow.getActiveTaskStage(task.current_stage_id) : null;
      if (stage?.status === "active") store.workflow.updateTaskStage(stage.id, { status: "skipped", updated_at: now });
      store.tasks.updateTask(taskId, {
        status: "closed", workflow_state: "closed", current_run_id: null, next_action: "", slot_wait_seq: null, slot_continuation: 0, closed_at: now, closed_by: actor.name, close_reason: reason, updated_at: now,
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
      reconcileInboxNotificationTasks(store, [taskId], { includeDependents: true, now });
      const externalLabelClears: ExternalSessionLabelClear[] = runs
        .filter((run) => run.external_session === 1 && Boolean(run.connection_id) && Boolean(run.paseo_agent_id))
        .map((run) => ({
          taskId,
          connectionId: run.connection_id!,
          agentId: run.paseo_agent_id!,
          endpointGeneration: run.paseo_endpoint_generation ?? 0,
        }));
      return { task: requireTask(store, taskId), canceledRunIds: runs.map((run) => run.id), remoteNotice, blockedDependents, externalLabelClears };
    });
    const { externalLabelClears, ...closeResult } = result;
    for (const runId of closeResult.canceledRunIds) {
      this.deps.host.advanceTurnGeneration(runId);
      this.deps.host.forgetRun(runId);
    }
    this.deps.host.enqueueClose(taskId);
    emitFolioEvent({ type: "task.closed", taskId, at: now });
    if (externalLabelClears.length > 0 && this.deps.host.clearExternalSessionLabel) {
      const clearLabel = this.deps.host.clearExternalSessionLabel;
      const work = Promise.allSettled(externalLabelClears.map((entry) => clearLabel(entry))).then(() => undefined);
      this.deps.host.track?.(work);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const budget = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 800);
        timer.unref?.();
      });
      try {
        await Promise.race([work, budget]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    try {
      await this.deps.host.flushReadyWaits({ deferRemote: true });
    } catch (error: unknown) {
      const detail = error instanceof Error && "status" in error && "code" in error ? `${String(error.status)} ${String(error.code)}` : error instanceof Error ? error.name : "error";
      console.error("[folio] wait", detail);
    }
    try {
      await this.deps.host.drainWaitingSlots(closeResult.task.project_id, { deferRemote: true });
    } catch (error: unknown) {
      const detail = error instanceof Error && "status" in error && "code" in error ? `${String(error.status)} ${String(error.code)}` : error instanceof Error ? error.name : "error";
      console.error("[folio] slot", detail);
    }
    return closeResult;
  }
}