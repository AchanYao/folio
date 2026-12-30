import { selectPendingStage } from "@shared/pending-stage.js";
import { HttpError, httpError } from "../../errors.js";
import { requirePermissionSet } from "../../token-auth.js";
import { publishComment } from "../../events/bus.js";
import type { FolioStore } from "../../store/index.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import type { ProjectRow } from "../../store/tasks.js";
import type { ModelCandidate } from "@shared/dto/connection.js";
import { freezeWorktree } from "../attach-session-workspace.js";
import { insertSpawnedChildren, parseChildTaskBody } from "../child-tasks.js";
import { hasProjectDirectRunEnv, projectDefaultModelCandidates } from "../project-direct-run.js";
import { assertPendingStagesEnv } from "../stage-env-validation.js";
import { buildWaitRows, parseStageWaitBody } from "../stage-waits.js";
import { assertTaskNotClosed } from "../task-closure.js";
import { reconcileInboxNotificationTasks } from "../inbox-reconcile.js";
import { redactWebhookRunWrite } from "../webhook-run-write.js";
import {
  assertExpectedRun,
  assertNoBlockingReviewBrief,
  assertPaseoAction,
  humanBlockHeld,
  markWaiting,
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
  stopped(): boolean;
  track(work: Promise<void>): void;
  stamp(): string;
  knownSecrets(): string[];
  isLaunching(runId: string): boolean;
  captureCachedUsage(run: StageRunRow): void;
  advanceTurnGeneration(runId: string): void;
  forgetRun(runId: string): void;
  drainWaitingSlots(projectId: string, options?: { deferRemote?: boolean }): Promise<void>;
  flushReadyWaits(options?: { deferRemote?: boolean }): Promise<void>;
  runAdmissionTx<T>(fn: () => T): T;
  prepareStageInTx(taskId: string, stageId: string, actor: WorkflowActor): StageMaterial | null;
  settleStageEntry(taskId: string, prepared: StageMaterial, deferRemote: boolean, options: { fromQueue: boolean }): Promise<void>;
  spawnAgent(run: StageRunRow, token: string): Promise<unknown>;
  deliverDueDelay(taskId: string, runId: string): Promise<void>;
  resolveProjectModels(project: ProjectRow, connectionId?: string | null): Promise<ModelCandidate[]>;
};

export type StageControlsDeps = { store: FolioStore; host: StageControlsHost };

function redactWaitInput(
  store: FolioStore,
  taskId: string,
  actor: WorkflowActor,
  body: Record<string, unknown>,
): { body: Record<string, unknown>; webhook: boolean } {
  const task = actor.stageRunId ? null : store.tasks.getTask(taskId);
  const run = actor.stageRunId
    ? store.runs.getStageRun(actor.stageRunId)
    : task?.current_run_id ? store.runs.getStageRun(task.current_run_id) : null;
  if (run?.driver_type !== "webhook") return { body, webhook: false };
  if (typeof body.reason !== "string") return { body, webhook: true };
  return { body: { ...body, reason: redactWebhookRunWrite(store, run, body.reason) }, webhook: true };
}

function redactChildInput(store: FolioStore, run: StageRunRow, body: Record<string, unknown>): Record<string, unknown> {
  if (run.driver_type !== "webhook" || !Array.isArray(body.tasks)) return body;
  const selected = body.tasks.map((raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const record = raw as Record<string, unknown>;
    const picked: Record<string, unknown> = {};
    if (typeof record.title === "string") picked.title = record.title;
    if (typeof record.description === "string") picked.description = record.description;
    return picked;
  });
  if (selected.every((item) => item === null || Object.keys(item).length === 0)) return body;
  const redacted = redactWebhookRunWrite(store, run, selected);
  return {
    ...body,
    tasks: body.tasks.map((raw, index) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
      const target = redacted[index];
      if (!target || typeof target !== "object" || Array.isArray(target)) return raw;
      const next = { ...(raw as Record<string, unknown>) };
      if (typeof next.title === "string" && typeof target.title === "string") next.title = target.title;
      if (typeof next.description === "string" && typeof target.description === "string") next.description = target.description;
      return next;
    }),
  };
}

function logChildFollowUp(scope: string, error: unknown): void {
  console.error(`[folio] child tasks ${scope}`, error instanceof HttpError ? `${error.status} ${error.code}` : error instanceof Error ? error.name : "error");
}

export class StageControls {
  constructor(private readonly deps: StageControlsDeps) {}

  private get store(): FolioStore {
    return this.deps.store;
  }

  async declareStageWait(taskId: string, actor: WorkflowActor, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const store = this.store;
    const waitInput = redactWaitInput(store, taskId, actor, body);
    const parsed = parseStageWaitBody(waitInput.body, waitInput.webhook ? [] : this.deps.host.knownSecrets());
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
    const { host } = this.deps;
    const parent = requireTask(store, taskId);
    const spawningRun = actor.stageRunId ? store.runs.getStageRun(actor.stageRunId) : null;
    const childInput = spawningRun ? redactChildInput(store, spawningRun, body) : body;
    const parsed = parseChildTaskBody(childInput, parent.project_id);
    if (actor.kind === "agent" && !actor.stageRunId && actor.tokenPermissions) {
      if (parsed.autoStart || parsed.tasks.some((item) => item.waitForCompletion)) {
        requirePermissionSet(actor.tokenPermissions, "tasks:write", "workflow:write");
      }
    }
    const project = store.tasks.getProject(parent.project_id);
    const needsDirectModels = Boolean(project && !project.default_template_id
      && hasProjectDirectRunEnv(store, project)
      && projectDefaultModelCandidates(project).length === 0
      && parsed.tasks.some((item) => !item.templateId));
    const autoModels = needsDirectModels && project
      ? await host.resolveProjectModels(project, project.default_connection_id)
      : [];
    const now = host.stamp();
    const created = host.runAdmissionTx(() => {
      const task = requireTask(store, taskId);
      assertTaskNotClosed(task);
      if (workflowAlreadyDone(task)) throw httpError(409, "already_done", "workflow.already_done");
      if (task.project_id !== parent.project_id) throw httpError(403, "cross_project", "task_event.child_cross_project");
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
      const spawned = insertSpawnedChildren(store, task, stage, run.id, actor.name, parsed.tasks, host.knownSecrets(), now, autoModels, {
        autoStart: parsed.autoStart,
        descriptionRedacted: spawningRun?.driver_type === "webhook",
      });
      recordActivity(store, task.id, actor, "child_tasks_spawned", `创建了 ${spawned.ids.length} 个子任务。`, now);
      if (!parsed.autoStart) return { ...spawned, prepared: [], projectId: task.project_id };
      const startActor: WorkflowActor = { kind: "system", name: actor.name };
      const childProject = store.tasks.getProject(task.project_id);
      const prepared = spawned.ids.map((id) => {
        freezeWorktree(store, requireTask(store, id), childProject, undefined, now);
        const child = requireTask(store, id);
        const stages = store.workflow.listTaskStages(id);
        assertPendingStagesEnv(store, child, childProject, stages, [], { childTitle: child.title });
        const unmet = unmetBlocks(store, id);
        if (unmet.length > 0) {
          markWaiting(store, child, unmet, now);
          return null;
        }
        const first = selectPendingStage(child.current_stage_id, stages);
        return first ? host.prepareStageInTx(id, first.id, startActor) : null;
      });
      return { ...spawned, prepared, projectId: task.project_id };
    });
    // The receipt is committed. None of the following work can undo it or wait on Paseo.
    if (!host.stopped()) {
      try {
        const comment = store.collaboration.getComment(created.commentId);
        if (comment) publishComment(comment);
      } catch (error) { logChildFollowUp("comment", error); }
    }
    const options = { deferRemote: true };
    let queued = false;
    for (const entry of created.prepared) {
      if (host.stopped()) break;
      if (!entry) { queued = true; continue; }
      try { await host.settleStageEntry(entry.run.task_id, entry, true, { fromQueue: true }); }
      catch (error) { logChildFollowUp("entry", error); }
    }
    if (queued && !host.stopped()) {
      host.track(host.drainWaitingSlots(created.projectId, options).catch((error: unknown) => logChildFollowUp("slot", error)));
    }
    if (!host.stopped()) {
      try { await host.flushReadyWaits(options); }
      catch (error) { logChildFollowUp("wait", error); }
    }
    return { taskIds: created.ids };
  }
}