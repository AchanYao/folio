import { httpError } from "../../errors.js";
import { requirePermissionSet } from "../../token-auth.js";
import { publishComment } from "../../events/bus.js";
import type { FolioStore } from "../../store/index.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import type { ProjectRow } from "../../store/tasks.js";
import type { ModelCandidate } from "@shared/dto/connection.js";
import { insertSpawnedChildren, parseChildTaskBody } from "../child-tasks.js";
import { hasProjectDirectRunEnv, projectDefaultModelCandidates } from "../project-direct-run.js";
import { buildWaitRows, parseStageWaitBody } from "../stage-waits.js";
import { assertTaskNotClosed } from "../task-closure.js";
import { reconcileInboxNotificationTasks } from "../inbox-reconcile.js";
import {
  assertExpectedRun,
  assertNoBlockingReviewBrief,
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
  resolveProjectModels(project: ProjectRow, connectionId?: string | null): Promise<ModelCandidate[]>;
};

export type StageControlsDeps = { store: FolioStore; host: StageControlsHost };

export class StageControls {
  constructor(private readonly deps: StageControlsDeps) {}

  private get store(): FolioStore {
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
      if (workflowAlreadyDone(task)) throw httpError(409, "already_done", "workflow.already_done");
      const stage = task.current_stage_id ? store.workflow.getActiveTaskStage(task.current_stage_id) : null;
      const run = task.current_run_id ? store.runs.getStageRun(task.current_run_id) : null;
      if (!stage || stage.task_id !== task.id || stage.kind !== "agent" || !run || run.task_stage_id !== stage.id || OPEN_RUN_STATUS[run.status] !== true) {
        throw httpError(409, "not_active", "workflow.wait_agent_stage_only");
      }
      if (actor.stageRunId) {
        const token = actor.tokenId ? store.auth.getRunToken(actor.tokenId) : null;
        if (!token || token.revoked_at || token.stage_run_id !== run.id || token.task_id !== task.id || actor.stageRunId !== run.id) {
          throw httpError(401, "agent_auth", "agent.token_invalid");
        }
      } else {
        assertExpectedRun(task, typeof body.expectedRunId === "string" || body.expectedRunId === null ? body.expectedRunId : undefined);
        assertPaseoAction(run, actor);
      }
      if (run.status === "starting" && this.deps.host.isLaunching(run.id)) {
        throw httpError(409, "already_starting", "workflow.wait_stage_starting");
      }
      assertNoBlockingReviewBrief(store, task.id, stage.id, { blockRevisionRequested: false });
      if (store.workflow.activeStageWait(task.id)) {
        throw httpError(409, "wait_active", "workflow.wait_active");
      }
      const built = buildWaitRows(store, task, stage, run.id, parsed, now);
      if (built.already) return { waited: false, status: "already_satisfied", remoteStopped: false, triggers: built.triggers };
      store.workflow.insertStageWait(built.wait, built.conditions);
      this.deps.host.captureCachedUsage(run);
      store.auth.revokeRunTokens(run.id, now);
      store.runs.updateStageRun(run.id, { status: "canceled", finished_at: now, updated_at: now, auto_reject_parked: 0, resource_resume_json: null });
      store.tasks.updateTask(task.id, {
        workflow_state: "waiting_dependencies",
        current_stage_id: stage.id,
        current_run_id: null,
        slot_wait_seq: null,
        slot_continuation: 0,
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
      reconcileInboxNotificationTasks(store, [task.id], { now });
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
      throw httpError(403, "forbidden", "workflow.wait_cancel_forbidden");
    }
    const store = this.store;
    const now = this.deps.host.stamp();
    const prepared = store.transaction(() => {
      const task = requireTask(store, taskId);
      assertTaskNotClosed(task);
      assertExpectedRun(task, expectedRunId);
      const wait = store.workflow.activeStageWait(task.id);
      if (!wait || task.workflow_state !== "waiting_dependencies") {
        throw httpError(409, "not_active", "workflow.wait_missing");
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
      if (!stage || unmetBlocks(store, task.id).length > 0) {
        reconcileInboxNotificationTasks(store, [task.id], { now });
        return null;
      }
      const next = this.deps.host.prepareStageInTx(task.id, stage.id, actor);
      reconcileInboxNotificationTasks(store, [task.id], { now });
      return next;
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
    if (actor.kind === "agent" && !actor.stageRunId && actor.tokenPermissions) {
      if (parsed.autoStart !== false || parsed.tasks.some((item) => item.waitForCompletion !== false)) {
        requirePermissionSet(actor.tokenPermissions, "tasks:write", "workflow:write");
      }
    }
    const now = this.deps.host.stamp();
    const project = store.tasks.getProject(parent.project_id);
    const needsDirectModels = Boolean(project && !project.default_template_id
      && hasProjectDirectRunEnv(store, project)
      && projectDefaultModelCandidates(project).length === 0
      && parsed.tasks.some((item) => !item.templateId));
    const autoModels = needsDirectModels && project
      ? await this.deps.host.resolveProjectModels(project, project.default_connection_id)
      : [];
    const created = store.transaction(() => {
      const task = requireTask(store, taskId);
      assertTaskNotClosed(task);
      if (workflowAlreadyDone(task)) throw httpError(409, "already_done", "workflow.already_done");
      const stage = task.current_stage_id ? store.workflow.getActiveTaskStage(task.current_stage_id) : null;
      const run = task.current_run_id ? store.runs.getStageRun(task.current_run_id) : null;
      if (!stage || stage.task_id !== task.id || stage.kind !== "agent" || !run || run.task_stage_id !== stage.id || OPEN_RUN_STATUS[run.status] !== true) {
        throw httpError(409, "not_active", "workflow.child_agent_stage_only");
      }
      if (actor.stageRunId) {
        const token = actor.tokenId ? store.auth.getRunToken(actor.tokenId) : null;
        if (!token || token.revoked_at || token.stage_run_id !== run.id || token.task_id !== task.id || actor.stageRunId !== run.id) {
          throw httpError(401, "agent_auth", "agent.token_invalid");
        }
        if (stage.allow_agent_spawn_tasks !== 1) {
          throw httpError(403, "agent_spawn_disabled", "workflow.child_spawn_disabled");
        }
        if (store.runs.countRunChildren(run.id) + parsed.tasks.length > 20) {
          throw httpError(400, "child_task_limit", "workflow.child_task_limit");
        }
      }
      const last = store.workflow.listTaskStages(task.id).at(-1);
      if (last && stage.id === last.id && parsed.tasks.some((item) => item.waitForCompletion)) {
        throw httpError(400, "last_stage", "workflow.child_last_stage");
      }
      const spawned = insertSpawnedChildren(store, task, stage, run.id, actor.name, parsed.tasks, this.deps.host.knownSecrets(), now, autoModels, { autoStart: parsed.autoStart });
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