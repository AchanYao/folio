import { HttpError } from "../../errors.js";
import { publishComment } from "../../events/bus.js";
import type { DeskStore } from "../../store/index.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import { insertSpawnedChildren, parseChildTaskBody } from "../child-tasks.js";
import { buildWaitRows, parseStageWaitBody } from "../stage-waits.js";
import { assertTaskNotClosed } from "../task-closure.js";
import {
  assertExpectedRun,
  assertPaseoAction,
  humanBlockHeld,
  OPEN_RUN_STATUS,
  recordActivity,
  requireTask,
  type StageMaterial,
  type WorkflowActor,
  unmetBlocks,
  workflowAlreadyDone,
} from "./rules.js";

// Stage parking and fan-out. Parking releases the run and the concurrency slot
// while the task keeps waiting on external evidence; cancelling resumes the same
// stage. Child tasks are created against the pointed run and can start themselves.
// Both write in one transaction and only touch Paseo after it commits.

export type StageControlsHost = {
  stamp(): string;
  knownSecrets(): string[];
  isLaunching(runId: string): boolean;
  captureCachedUsage(run: StageRunRow): void;
  advanceTurnGeneration(runId: string): void;
  forgetRun(runId: string): void;
  drainWaitingSlots(projectId: string): Promise<void>;
  flushReadyWaits(): Promise<void>;
  prepareStageInTx(taskId: string, stageId: string, actor: WorkflowActor): StageMaterial | null;
  spawnAgent(run: StageRunRow, token: string): Promise<void>;
  deliverDueDelay(taskId: string, runId: string): Promise<void>;
  startWorkflow(taskId: string, actor: WorkflowActor): Promise<void>;
};

export type StageControlsDeps = { store: DeskStore; host: StageControlsHost };

export class StageControls {
  constructor(private readonly deps: StageControlsDeps) {}

  private get store(): DeskStore {
    return this.deps.store;
  }

  async declareStageWait(taskId: string, actor: WorkflowActor, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const store = this.store;
    const parsed = parseStageWaitBody(body, this.deps.host.knownSecrets());
    const now = this.deps.host.stamp();
    let canceledRunId: string | null = null;
    const outcome = store.transaction(() => {
      const task = requireTask(store, taskId);
      assertTaskNotClosed(task);
      if (workflowAlreadyDone(task)) throw new HttpError(409, "already_done", "任务已经验收。", undefined, "This task is already complete.");
      const stage = task.current_stage_id ? store.workflow.getActiveTaskStage(task.current_stage_id) : null;
      const run = task.current_run_id ? store.runs.getStageRun(task.current_run_id) : null;
      if (!stage || stage.task_id !== task.id || stage.kind !== "agent" || !run || run.task_stage_id !== stage.id || OPEN_RUN_STATUS[run.status] !== true) {
        throw new HttpError(409, "not_active", "只有正在运行的代理阶段可以等待。", undefined, "Only a running agent stage can wait.");
      }
      if (actor.stageRunId) {
        const token = actor.tokenId ? store.auth.getRunToken(actor.tokenId) : null;
        if (!token || token.revoked_at || token.stage_run_id !== run.id || token.task_id !== task.id || actor.stageRunId !== run.id) {
          throw new HttpError(401, "agent_auth", "令牌无效或已吊销。");
        }
      } else {
        assertExpectedRun(task, typeof body.expectedRunId === "string" || body.expectedRunId === null ? body.expectedRunId : undefined);
        assertPaseoAction(run, actor);
      }
      if (run.status === "starting" && this.deps.host.isLaunching(run.id)) {
        throw new HttpError(409, "already_starting", "当前阶段正在启动代理，请稍后再等待。", undefined, "The stage agent is still starting.");
      }
      if (store.workflow.activeStageWait(task.id)) {
        throw new HttpError(409, "wait_active", "当前阶段已经在等待。", undefined, "This stage is already waiting.");
      }
      const built = buildWaitRows(store, task, stage, run.id, parsed, now);
      if (built.already) return { waited: false, status: "already_satisfied", remoteStopped: false, triggers: built.triggers };
      store.workflow.insertStageWait(built.wait, built.conditions);
      this.deps.host.captureCachedUsage(run);
      store.auth.revokeRunTokens(run.id, now);
      store.runs.updateStageRun(run.id, { status: "canceled", finished_at: now, updated_at: now, auto_reject_parked: 0 });
      store.tasks.updateTask(task.id, {
        workflow_state: "waiting_dependencies",
        current_stage_id: stage.id,
        current_run_id: null,
        status: humanBlockHeld(store, task) ? "blocked" : "in_progress",
        updated_at: now,
      });
      recordActivity(store, task.id, actor, "stage_wait_started", built.wait.reason || "阶段开始等待外部事件。", now);
      store.workflow.appendTaskEvent({
        type: "stage.wait_started",
        taskId: task.id,
        projectId: task.project_id,
        stageId: stage.id,
        stageRunId: run.id,
        at: now,
        payload: { waitId: built.wait.id, reason: built.wait.reason },
      });
      canceledRunId = run.id;
      return { waited: true, status: "waiting", remoteStopped: false, waitId: built.wait.id, stageId: stage.id };
    });
    if (canceledRunId) {
      this.deps.host.advanceTurnGeneration(canceledRunId);
      this.deps.host.forgetRun(canceledRunId);
      const task = store.tasks.getTask(taskId);
      if (task) await this.deps.host.drainWaitingSlots(task.project_id);
    }
    await this.deps.host.flushReadyWaits();
    return outcome;
  }

  async cancelStageWait(taskId: string, actor: WorkflowActor, expectedRunId: string | null | undefined): Promise<Record<string, unknown>> {
    if (actor.stageRunId && actor.allowWorkflowAdmin !== true) {
      throw new HttpError(403, "forbidden", "阶段令牌不能取消等待。", undefined, "A stage token cannot cancel a wait.");
    }
    const store = this.store;
    const now = this.deps.host.stamp();
    const prepared = store.transaction(() => {
      const task = requireTask(store, taskId);
      assertTaskNotClosed(task);
      assertExpectedRun(task, expectedRunId);
      const wait = store.workflow.activeStageWait(task.id);
      if (!wait || task.workflow_state !== "waiting_dependencies") {
        throw new HttpError(409, "not_active", "当前没有可取消的阶段等待。", undefined, "There is no stage wait to cancel.");
      }
      const stage = store.workflow.getActiveTaskStage(wait.task_stage_id);
      store.workflow.markStageWait(wait.id, "canceled", now);
      store.workflow.appendTaskEvent({
        type: "stage.wait_canceled",
        taskId: task.id,
        projectId: task.project_id,
        stageId: wait.task_stage_id,
        stageRunId: null,
        at: now,
        payload: { waitId: wait.id },
      });
      recordActivity(store, task.id, actor, "stage_wait_canceled", "已取消阶段等待，继续当前阶段。", now);
      if (!stage || unmetBlocks(store, task.id).length > 0) return null;
      return this.deps.host.prepareStageInTx(task.id, stage.id, actor);
    });
    if (prepared?.kind === "agent") await this.deps.host.spawnAgent(prepared.run, prepared.token);
    if (prepared?.kind === "delay" && prepared.run.wake_at && prepared.run.wake_at <= this.deps.host.stamp()) {
      await this.deps.host.deliverDueDelay(prepared.run.task_id, prepared.run.id);
    }
    const task = requireTask(store, taskId);
    if (task.workflow_state === "waiting_slot") await this.deps.host.drainWaitingSlots(task.project_id);
    await this.deps.host.flushReadyWaits();
    return { continued: true, remoteStopped: false, workflowState: task.workflow_state };
  }

  async spawnChildTasks(taskId: string, actor: WorkflowActor, body: Record<string, unknown>): Promise<{ taskIds: string[] }> {
    const store = this.store;
    const parent = requireTask(store, taskId);
    const parsed = parseChildTaskBody(body, parent.project_id);
    const now = this.deps.host.stamp();
    const created = store.transaction(() => {
      const task = requireTask(store, taskId);
      assertTaskNotClosed(task);
      if (workflowAlreadyDone(task)) throw new HttpError(409, "already_done", "任务已经验收。", undefined, "This task is already complete.");
      const stage = task.current_stage_id ? store.workflow.getActiveTaskStage(task.current_stage_id) : null;
      const run = task.current_run_id ? store.runs.getStageRun(task.current_run_id) : null;
      if (!stage || stage.task_id !== task.id || stage.kind !== "agent" || !run || run.task_stage_id !== stage.id || OPEN_RUN_STATUS[run.status] !== true) {
        throw new HttpError(409, "not_active", "只有正在运行的代理阶段可以创建子任务。", undefined, "Only a running agent stage can create child tasks.");
      }
      if (actor.stageRunId) {
        const token = actor.tokenId ? store.auth.getRunToken(actor.tokenId) : null;
        if (!token || token.revoked_at || token.stage_run_id !== run.id || token.task_id !== task.id || actor.stageRunId !== run.id) {
          throw new HttpError(401, "agent_auth", "令牌无效或已吊销。");
        }
        if (stage.allow_agent_spawn_tasks !== 1) {
          throw new HttpError(403, "agent_spawn_disabled", "当前阶段不允许创建子任务。", undefined, "This stage cannot create child tasks.");
        }
        if (store.runs.countRunChildren(run.id) + parsed.tasks.length > 20) {
          throw new HttpError(400, "child_task_limit", "这个阶段运行最多创建 20 个子任务。", undefined, "This stage run can create at most 20 child tasks.");
        }
      }
      const last = store.workflow.listTaskStages(task.id).at(-1);
      if (last && stage.id === last.id && parsed.tasks.some((item) => item.waitForCompletion)) {
        throw new HttpError(400, "last_stage", "最后阶段不能靠子任务完成来解锁。请改用阶段等待，完成后再交付。", undefined, "The last stage cannot wait on child tasks. Use a stage wait, then deliver.");
      }
      const spawned = insertSpawnedChildren(store, task, stage, run.id, actor.name, parsed.tasks, this.deps.host.knownSecrets(), now);
      recordActivity(store, task.id, actor, "child_tasks_spawned", `创建了 ${spawned.ids.length} 个子任务。`, now);
      return spawned;
    });
    const comment = store.collaboration.getComment(created.commentId);
    if (comment) publishComment(comment);
    if (parsed.autoStart) {
      for (const id of created.ids) await this.deps.host.startWorkflow(id, { kind: "system", name: actor.name });
    }
    await this.deps.host.flushReadyWaits();
    return { taskIds: created.ids };
  }
}