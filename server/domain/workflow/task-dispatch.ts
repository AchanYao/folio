import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import { renderError } from "@shared/errors.js";
import { newId } from "../../crypto.js";
import { assertProjectActive } from "../../default-project.js";
import { ExternalHttpError, HttpError, httpError } from "../../errors.js";
import { assertPrivilegedStagesPermissions, requirePermissionSet } from "../../token-auth.js";
import { AGENT_LANGUAGE, errorBody } from "../../i18n.js";
import { emitFolioEvent, publishComment } from "../../events/bus.js";
import { redactSensitiveText } from "../../redact.js";
import type { FolioStore } from "../../store/index.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import type { ProjectRow, TaskRow } from "../../store/tasks.js";
import type { WorkflowStageRow } from "../../store/templates.js";
import type { ModelCandidate } from "@shared/dto/connection.js";
import type { TaskStageRow } from "../../store/workflow.js";
import { stageEnvIssuesError } from "../../stage-env.js";
import type { StartWorktree } from "../../project-fields.js";
import { assertTaskNotClosed } from "../task-closure.js";
import { reconcileInboxNotificationTasks } from "../inbox-reconcile.js";
import { parseDispatchRequest, type DispatchRequest, type SplitChildSpec } from "../task-dispatch-parse.js";
import { protectWebhookCapabilityWrite } from "../webhook-run-write.js";
import { buildTaskRow } from "../tasks/factory.js";
import { buildDirectRunStageInput, directRunIsolateWorkspace, hasProjectDirectRunEnv, projectDefaultModelCandidates, projectUsesWebhook } from "../project-direct-run.js";
import { assertExplicitConnectionsExist, assertPendingStagesEnv, projectEnvStages } from "../stage-env-validation.js";
import { assertNewStagesResourceWriteAuthority } from "../resource-pools/guards.js";
import { validateStagesResourceClaims } from "../resource-pools/settings.js";
import {
  assertExpectedRun,
  assertNoBlockingReviewBrief,
  assertPaseoAction,
  markWaiting,
  OPEN_RUN_STATUS,
  recordActivity,
  requireTask,
  unmetBlocks,
  workflowAlreadyDone,
  workflowCloseBlocked,
  type StageMaterial,
  type WorkflowActor,
} from "./rules.js";

export type TaskDispatchHost = {
  stopped(): boolean;
  track(work: Promise<void>): void;
  stamp(): string;
  knownSecrets(): string[];
  captureCachedUsage(run: StageRunRow): void;
  prepareLateUsage(run: StageRunRow, status: "delivered" | "rejected"): (() => void) | undefined;
  advanceTurnGeneration(runId: string): void;
  forgetRun(runId: string): void;
  adoptCachedSpawn(runId: string): void;
  materializeStage(task: TaskRow, stage: TaskStageRow, project: ProjectRow, actor: WorkflowActor, now: string, queueWithoutRun: boolean): StageMaterial | null;
  deliverDueDelay(taskId: string, runId: string, responseFinished?: Promise<boolean>): Promise<void>;
  spawnAgent(run: StageRunRow, token: string): Promise<unknown>;
  startWorkflow(taskId: string, actor: WorkflowActor, options?: { deferRemote?: boolean }): Promise<void>;
  evaluateBlockedDependents(taskId: string): Promise<void>;
  flushReadyWaits(): Promise<void>;
  wakeUnlockedAndDrain?(taskId: string, projectId: string, options?: { batchSeq?: number; deferRemote?: boolean }): Promise<void>;
  drainWaitingSlots(projectId: string, options?: { deferRemote?: boolean }): Promise<void>;
  enqueueArchive(taskId: string, deliveredRunId: string | null, completionId: string | null, response?: Promise<boolean>, nextLaunch?: Promise<unknown>): void;
  enqueueClose(taskId: string): void;
  activity(taskId: string, actor: WorkflowActor, kind: string, body: string, at?: string): void;
  resolveProjectModels(project: ProjectRow, connectionId?: string | null): Promise<ModelCandidate[]>;
};

export type TaskDispatchDeps = { store: FolioStore; host: TaskDispatchHost };

type PendingComment = { id: string; task_id: string; stage_run_id: string | null; actor_type: "agent"; actor_name: string; body: string; created_at: string };

type SplitChildResult = { id: string; projectId: string; autoStart: boolean; title: string };

type DispatchFollow = {
  taskId: string;
  originalProjectId: string;
  targetProjectId: string | null;
  comment: PendingComment;
  stageRunId: string;
  summary: string;
  launch: { run: StageRunRow; token: string } | null;
  dueDelayRunId: string | null;
  completed: { completionId: string } | null;
  closed: boolean;
  splitChildren: SplitChildResult[] | null;
  lateUsage?: () => void;
};

export type DispatchOutcome = {
  action: DispatchRequest["action"];
  task: TaskRow;
  commentId: string;
  [key: string]: unknown;
};

type Prepared = { action: DispatchRequest["action"]; result: Record<string, unknown>; follow: DispatchFollow };

export class TaskDispatchFlow {
  constructor(private readonly deps: TaskDispatchDeps) {}

  private get store(): FolioStore {
    return this.deps.store;
  }

  private get host(): TaskDispatchHost {
    return this.deps.host;
  }

  async run(taskId: string, actor: WorkflowActor, body: Record<string, unknown>, responseFinished?: Promise<boolean>): Promise<DispatchOutcome> {
    const preTask = requireTask(this.store, taskId);
    const request = parseDispatchRequest(protectWebhookCapabilityWrite(this.store, actor.stageRunId, body), this.host.knownSecrets(), Boolean(actor.stageRunId));
    if (actor.kind === "agent" && !actor.stageRunId && actor.tokenPermissions) {
      if (request.action === "complete") {
        requirePermissionSet(actor.tokenPermissions, "workflow:write", "tasks:accept");
      } else if (request.action === "split") {
        requirePermissionSet(actor.tokenPermissions, "workflow:write", "tasks:write");
      }
    }
    if (preTask.current_run_id) this.host.adoptCachedSpawn(preTask.current_run_id);
    if (actor.stageRunId && body.expectedRunId !== undefined && body.expectedRunId !== null && body.expectedRunId !== "" && body.expectedRunId !== preTask.current_run_id) {
      throw httpError(409, "stale_run", "workflow.run_not_current");
    }
    const expectedRunId = typeof body.expectedRunId === "string" && body.expectedRunId.trim() ? body.expectedRunId.trim() : body.expectedRunId === null ? null : undefined;
    const now = this.host.stamp();
    const autoModels = await this.resolveDirectModels(preTask, request);
    const prepared = this.store.transaction(() => {
      const next = this.prepare(taskId, actor, request, expectedRunId, now, autoModels);
      reconcileInboxNotificationTasks(this.store, [taskId], { includeDependents: next.follow.closed || next.follow.completed !== null, now });
      return next;
    });
    const outcome = await this.settle(prepared, responseFinished);
    return outcome;
  }

  private async resolveDirectModels(preTask: TaskRow, request: DispatchRequest): Promise<Map<string, ModelCandidate[]>> {
    const resolved = new Map<string, ModelCandidate[]>();
    const collect = async (project: ProjectRow, connectionId?: string | null) => {
      if (projectDefaultModelCandidates(project).length > 0) return;
      const hostId = connectionId?.trim() || "";
      const key = `${project.id}\0${hostId}`;
      if (resolved.has(key)) return;
      resolved.set(key, await this.host.resolveProjectModels(project, hostId || null));
    };
    if (request.action === "run_direct") {
      const target = request.projectId ? this.store.tasks.getProject(request.projectId) : this.store.tasks.getProject(preTask.project_id);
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
        const project = spec.projectId ? this.store.tasks.getProject(spec.projectId) : this.store.tasks.getProject(preTask.project_id);
        if (!project || project.default_template_id || !hasProjectDirectRunEnv(this.store, project)) continue;
        await collect(project, project.default_connection_id);
      }
    }
    return resolved;
  }

  private prepare(
    taskId: string,
    actor: WorkflowActor,
    request: DispatchRequest,
    expectedRunId: string | null | undefined,
    now: string,
    autoModels: ReadonlyMap<string, ModelCandidate[]>,
  ): Prepared {
    const { store } = this;
    const task = requireTask(store, taskId);
    assertTaskNotClosed(task);
    if (workflowAlreadyDone(task)) throw httpError(409, "already_done", "workflow.already_done");
    if (!actor.stageRunId) {
      assertExpectedRun(task, expectedRunId);
      const currentRun = task.current_run_id ? store.runs.getStageRun(task.current_run_id) : null;
      assertPaseoAction(currentRun, actor);
    }
    const stage = task.current_stage_id ? store.workflow.getActiveTaskStage(task.current_stage_id) : null;
    const run = task.current_run_id ? store.runs.getStageRun(task.current_run_id) : null;
    if (!stage || stage.task_id !== task.id || stage.kind !== "agent" || stage.allow_agent_dispatch !== 1
      || !run || run.task_id !== task.id || run.task_stage_id !== stage.id || task.current_run_id !== run.id || OPEN_RUN_STATUS[run.status] !== true) {
      throw httpError(403, "dispatch_disabled", "workflow.dispatch_disabled");
    }
    if (actor.stageRunId) {
      const token = actor.tokenId ? store.auth.getRunToken(actor.tokenId) : null;
      if (!token || token.revoked_at !== null || token.stage_run_id !== run.id || token.task_id !== task.id || actor.stageRunId !== run.id) {
        throw httpError(401, "agent_auth", "agent.token_invalid");
      }
    } else if (actor.kind === "agent" && actor.tokenPermissions && (stage.auto_advance === 0 || run.status === "waiting_human")) {
      requirePermissionSet(actor.tokenPermissions, "workflow:approve_human");
    }
    if (store.workflow.listTaskStages(task.id).some((item) => item.position > stage.position)) {
      throw httpError(409, "dispatch_not_last", "workflow.dispatch_not_last");
    }
    assertNoBlockingReviewBrief(store, task.id, stage.id);
    this.host.captureCachedUsage(run);
    const lateUsage = this.host.prepareLateUsage(run, "delivered");
    let prepared: Prepared;
    if (request.action === "route_project_template") prepared = this.prepareRoute(task, stage, run, actor, request, now);
    else if (request.action === "run_direct") prepared = this.prepareDirect(task, stage, run, actor, request, now, autoModels);
    else if (request.action === "complete") prepared = this.prepareComplete(task, stage, run, actor, request, now);
    else prepared = this.prepareSplit(task, stage, run, actor, request, now, autoModels);
    return lateUsage ? { ...prepared, follow: { ...prepared.follow, lateUsage } } : prepared;
  }

  private prepareRoute(
    task: TaskRow,
    stage: TaskStageRow,
    run: StageRunRow,
    actor: WorkflowActor,
    request: Extract<DispatchRequest, { action: "route_project_template" }>,
    now: string,
  ): Prepared {
    const { store } = this;
    if (request.projectId === DEFAULT_PROJECT_ID) throw httpError(400, "bad_field", "workflow.dispatch_route_default");
    const target = store.tasks.getProject(request.projectId);
    if (!target) throw httpError(400, "bad_project", "project.not_found");
    assertProjectActive(target);
    const templateId = request.templateId ?? target.default_template_id;
    if (!templateId) throw httpError(400, "no_template", "template.none_available");
    const { template, stages: templateStages } = store.workflow.requireTaskTemplate(templateId);
    if (actor.kind === "agent" && !actor.stageRunId && actor.tokenPermissions) {
      const existingStages = store.workflow.listTaskStages(task.id);
      const isFinalManualGate = existingStages.at(-1)?.id === stage.id && (stage.kind === "human_only" || stage.auto_advance === 0);
      const tail = templateStages.at(-1);
      if (isFinalManualGate && tail && tail.kind !== "human_only" && (tail.kind === "delay" || tail.auto_advance === 1)) {
        requirePermissionSet(actor.tokenPermissions, "tasks:accept");
      }
    }
    this.assertExternalIdentityFree(task, target.id);
    const offset = stage.position + 1;
    const unmet = unmetBlocks(store, task.id);
    assertExplicitConnectionsExist(store, templateStages);
    assertPendingStagesEnv(store, null, target, projectEnvStages(templateStages, offset), []);
    const worktree = freezeDispatchWorktree(task, request.worktree, target);
    store.tasks.updateTask(task.id, {
      project_id: target.id,
      template_id: template.id,
      resource_template_id: template.id,
      max_rejects: template.max_rejects,
      reject_limit_prompt: template.reject_limit_prompt,
      archive_agent_on_stage_deliver: template.archive_agent_on_stage_deliver,
      archive_workspace_on_workflow_complete: template.archive_workspace_on_workflow_complete,
      reuse_stage_agent: template.reuse_stage_agent,
      slot_wait_seq: null,
      slot_continuation: 0,
      ...worktree,
      ...(request.nextAction === undefined ? {} : { next_action: request.nextAction }),
      updated_at: now,
    });
    store.workflow.appendTaskStages(task.id, offset, templateStages.map((row) => ({ source_stage_id: row.id, stage: row })), now);
    const nextStage = store.workflow.listTaskStages(task.id).find((item) => item.position === offset)!;
    const commentBody = redact(`【任务分发】归入项目「${target.name}」并套用流程「${template.name}」。\n原因：${request.reason}`, this.host.knownSecrets());
    const comment = this.insertComment(task.id, run.id, actor, commentBody, now);
    const activity = `已分发到项目「${target.name}」，套用流程「${template.name}」。原因：${request.reason}`;
    this.host.activity(task.id, actor, "task_dispatched", redact(activity, this.host.knownSecrets()), now);
    const summary = `分发到 ${target.name} / ${template.name}`;
    this.finishRun(task, stage, run, actor, now, summary);
    const materialized = this.materializeNext(store.tasks.getTask(task.id)!, nextStage, target, actor, now, unmet.length > 0);
    return {
      action: request.action,
      result: { projectId: target.id, templateId: template.id, nextStageId: nextStage.id },
      follow: this.follow(task, comment, run.id, summary, materialized, target.id),
    };
  }

  private prepareDirect(
    task: TaskRow,
    stage: TaskStageRow,
    run: StageRunRow,
    actor: WorkflowActor,
    request: Extract<DispatchRequest, { action: "run_direct" }>,
    now: string,
    autoModels: ReadonlyMap<string, ModelCandidate[]>,
  ): Prepared {
    const { store } = this;
    const target = request.projectId ? store.tasks.getProject(request.projectId) : store.tasks.getProject(task.project_id);
    if (!target) throw httpError(400, "bad_project", "project.not_found");
    assertProjectActive(target);
    assertNewStagesResourceWriteAuthority(
      store,
      actor.stageRunId ? { kind: "run" } : { kind: actor.kind, permissions: actor.tokenPermissions },
      request.stages,
    );
    validateStagesResourceClaims(store, request.stages, target.id);
    if (actor.kind === "agent" && !actor.stageRunId && actor.tokenPermissions) {
      assertPrivilegedStagesPermissions(actor.tokenPermissions, request.stages);
      const existingStages = store.workflow.listTaskStages(task.id);
      const isFinalManualGate = existingStages.at(-1)?.id === stage.id && (stage.kind === "human_only" || stage.auto_advance === 0);
      const tail = request.stages.at(-1);
      if (isFinalManualGate && tail && tail.kind !== "human_only" && (tail.kind === "delay" || tail.auto_advance === 1)) {
        requirePermissionSet(actor.tokenPermissions, "tasks:accept");
      }
    }
    if (target.id !== task.project_id) this.assertExternalIdentityFree(task, target.id);
    const offset = stage.position + 1;
    const projectModels = projectDefaultModelCandidates(target);
    const stages = request.stages.map((item) => {
      if (item.kind !== "agent" || item.provider?.trim()) return item;
      const hostId = item.connection_id?.trim() || target.default_connection_id?.trim() || "";
      const models = projectModels.length > 0
        ? projectModels
        : autoModels.get(`${target.id}\0${hostId}`) ?? autoModels.get(`${target.id}\0${target.default_connection_id?.trim() ?? ""}`) ?? [];
      if (models.length === 0) return item;
      const first = models[0]!;
      return {
        ...item,
        provider: first.provider,
        mode_id: first.modeId ?? null,
        thinking_option_id: first.thinkingOptionId ?? null,
        model_candidates_json: JSON.stringify(models),
      };
    });
    assertExplicitConnectionsExist(store, stages);
    assertPendingStagesEnv(store, null, target, projectEnvStages(stages, offset), []);
    const worktree = freezeDispatchWorktree(task, request.worktree, target);
    store.tasks.updateTask(task.id, {
      project_id: target.id,
      template_id: null,
      resource_template_id: null,
      slot_wait_seq: null,
      slot_continuation: 0,
      ...worktree,
      ...(request.nextAction === undefined ? {} : { next_action: request.nextAction }),
      updated_at: now,
    });
    store.workflow.appendTaskStages(task.id, offset, stages.map((item) => ({ source_stage_id: null, stage: item })), now);
    const nextStage = store.workflow.listTaskStages(task.id).find((item) => item.position === offset)!;
    const moved = target.id !== task.project_id;
    const commentBody = redact(`【任务分发】${moved ? `归入项目「${target.name}」并` : ""}直接执行 ${request.stages.length} 个轻量阶段。\n原因：${request.reason}`, this.host.knownSecrets());
    const comment = this.insertComment(task.id, run.id, actor, commentBody, now);
    const activity = `${moved ? `已归入项目「${target.name}」并` : ""}直接分派 ${request.stages.length} 个轻量阶段。原因：${request.reason}`;
    this.host.activity(task.id, actor, "task_dispatched", redact(activity, this.host.knownSecrets()), now);
    const summary = `直接执行 ${request.stages.length} 个阶段`;
    this.finishRun(task, stage, run, actor, now, summary);
    const unmet = unmetBlocks(store, task.id);
    const materialized = this.materializeNext(store.tasks.getTask(task.id)!, nextStage, target, actor, now, unmet.length > 0);
    return {
      action: request.action,
      result: { projectId: target.id, templateId: null, nextStageId: nextStage.id },
      follow: this.follow(task, comment, run.id, summary, materialized, target.id),
    };
  }

  private prepareComplete(
    task: TaskRow,
    stage: TaskStageRow,
    run: StageRunRow,
    actor: WorkflowActor,
    request: Extract<DispatchRequest, { action: "complete" }>,
    now: string,
  ): Prepared {
    const { store } = this;
    if (workflowCloseBlocked(store, task, run)) throw httpError(409, "workflow_blocked", "workflow.close_blocked");
    const commentBody = redact(`【任务分发】当场答复并结单。\n\n${request.summary}\n\n原因：${request.reason}`, this.host.knownSecrets());
    const comment = this.insertComment(task.id, run.id, actor, commentBody, now);
    this.host.activity(task.id, actor, "task_dispatched", redact(`当场答复并结单：${request.summary}`, this.host.knownSecrets()), now);
    const completionId = recordActivity(store, task.id, actor, "accepted", `${actor.name} 完成最后阶段，流程已完成。`, now);
    this.finishRun(task, stage, run, actor, now, request.summary);
    store.auth.revokeTaskRunTokens(task.id, now);
    store.tasks.updateTask(task.id, {
      status: "done",
      completed_at: now,
      workflow_state: "completed",
      current_stage_id: stage.id,
      current_run_id: null,
      next_action: "",
      auto_reject_count: 0,
      auto_reject_source_stage_id: null,
      slot_wait_seq: null,
      slot_continuation: 0,
      updated_at: now,
    });
    store.workflow.appendTaskEvent({
      type: "workflow.completed",
      taskId: task.id,
      projectId: task.project_id,
      stageId: stage.id,
      stageRunId: null,
      at: now,
      payload: {},
    });
    return {
      action: request.action,
      result: {},
      follow: {
        taskId: task.id,
        originalProjectId: task.project_id,
        targetProjectId: task.project_id,
        comment,
        stageRunId: run.id,
        summary: request.summary,
        launch: null,
        dueDelayRunId: null,
        completed: { completionId },
        closed: false,
        splitChildren: null,
      },
    };
  }

  private prepareSplit(
    task: TaskRow,
    stage: TaskStageRow,
    run: StageRunRow,
    actor: WorkflowActor,
    request: Extract<DispatchRequest, { action: "split" }>,
    now: string,
    autoModels: ReadonlyMap<string, ModelCandidate[]>,
  ): Prepared {
    const { store } = this;
    const prepared = request.tasks.map((spec) => {
      if (spec.stages) {
        assertNewStagesResourceWriteAuthority(
          store,
          actor.stageRunId ? { kind: "run" } : { kind: actor.kind, permissions: actor.tokenPermissions },
          spec.stages,
        );
        validateStagesResourceClaims(store, spec.stages, spec.projectId ?? task.project_id);
      }
      return this.prepareChild(task, spec, autoModels);
    });
    const created: Array<{ id: string; project: ProjectRow; title: string; autoStart: boolean }> = [];
    for (let index = 0; index < prepared.length; index += 1) {
      const child = prepared[index]!;
      const spec = request.tasks[index]!;
      const id = newId("tsk");
      const worktree = frozenChildWorktree(spec.worktree, child.project);
      store.tasks.insertTask(buildTaskRow({
        id,
        project_id: child.project.id,
        title: spec.title,
        description: spec.description,
        acceptance_criteria: spec.acceptanceCriteria,
        priority: spec.priority,
        owner_type: task.owner_type,
        owner_name: task.owner_name,
        owner_agent_key: task.owner_agent_key,
        reviewer_name: task.reviewer_name,
        template_id: child.templateId,
        ...worktree,
        worktree_frozen: 1,
        created_at: now,
        updated_at: now,
      }));
      if (child.templateId) {
        store.workflow.bindTaskTemplate(id, child.templateId, now, { noDispatch: true });
      } else if (spec.stages) {
        store.workflow.insertCustomTaskStages(id, spec.stages.map((item) => ({ ...item, allow_agent_dispatch: 0 })), now);
      } else if (child.directRun) {
        if (child.directCandidates.length > 0 || projectUsesWebhook(store, child.project)) {
          const isolate = directRunIsolateWorkspace({ worktree_enabled: worktree.worktree_enabled }, child.project);
          store.workflow.insertCustomTaskStages(id, [buildDirectRunStageInput(store, child.project, isolate, child.directCandidates)], now);
        }
      }
      store.tasks.insertTaskLink({
        id: newId("lnk"),
        source_task_id: task.id,
        target_task_id: id,
        relation: "parent_of",
        unlock_stage_id: null,
        created_by: actor.name,
        created_at: now,
      });
      store.runs.insertRunChild(run.id, id, now);
      created.push({ id, project: child.project, title: spec.title, autoStart: spec.autoStart });
    }
    const childIds = created.map((item) => item.id);
    const lines = created.map((item) => `- ${item.id}（${item.project.name}）：${item.title}`).join("\n");
    const commentBody = redact(`【任务分发】拆分为 ${created.length} 个子任务：\n${lines}\n原因：${request.reason}`, this.host.knownSecrets());
    const comment = this.insertComment(task.id, run.id, actor, commentBody, now);
    const parentSummary = `拆分为 ${created.length} 个子任务`;
    this.finishRun(task, stage, run, actor, now, parentSummary);
    if (request.closeParent) {
      const closeReason = redact(`已拆分为子任务 ${childIds.join("、")}：${request.reason}`, this.host.knownSecrets());
      store.workflow.cancelActiveStageWaits(task.id, now);
      store.reviewBriefs.supersedeAllLiveBriefsForTask(task.id, now);
      store.tasks.updateTask(task.id, {
        status: "closed",
        workflow_state: "closed",
        current_run_id: null,
        next_action: "",
        closed_at: now,
        closed_by: actor.name,
        close_reason: closeReason,
        slot_wait_seq: null,
        slot_continuation: 0,
        updated_at: now,
      });
      store.workflow.appendTaskEvent({
        type: "task.closed",
        taskId: task.id,
        projectId: task.project_id,
        stageId: stage.id,
        stageRunId: null,
        at: now,
        payload: { closeReason, childTaskIds: childIds },
      });
      store.events.closePendingExternalStarts(task.id);
      this.host.activity(task.id, actor, "task_dispatched", redact(`已拆分为 ${created.length} 个子任务并关闭原任务。原因：${request.reason}`, this.host.knownSecrets()), now);
    } else {
      store.tasks.updateTask(task.id, {
        status: "awaiting_review",
        workflow_state: "waiting_human",
        current_run_id: null,
        slot_wait_seq: null,
        slot_continuation: 0,
        updated_at: now,
      });
      this.host.activity(task.id, actor, "task_dispatched", redact(`已拆分为 ${created.length} 个子任务，等待人工确认。原因：${request.reason}`, this.host.knownSecrets()), now);
    }
    return {
      action: request.action,
      result: { closed: request.closeParent, childTaskIds: childIds },
      follow: {
        taskId: task.id,
        originalProjectId: task.project_id,
        targetProjectId: task.project_id,
        comment,
        stageRunId: run.id,
        summary: parentSummary,
        launch: null,
        dueDelayRunId: null,
        completed: null,
        closed: request.closeParent,
        splitChildren: created.map((item) => ({ id: item.id, projectId: item.project.id, autoStart: item.autoStart, title: item.title })),
      },
    };
  }

  private prepareChild(task: TaskRow, spec: SplitChildSpec, autoModels: ReadonlyMap<string, ModelCandidate[]>): {
    project: ProjectRow;
    templateId: string | null;
    directRun: boolean;
    directCandidates: ModelCandidate[];
  } {
    const { store } = this;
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

  private materializeNext(task: TaskRow, nextStage: TaskStageRow, target: ProjectRow, actor: WorkflowActor, now: string, unmet: boolean) {
    if (unmet) {
      markWaiting(this.store, task, unmetBlocks(this.store, task.id), now, nextStage.id);
      return { launch: null as { run: StageRunRow; token: string } | null, dueDelayRunId: null as string | null };
    }
    const materialized = this.host.materializeStage(task, nextStage, target, actor, now, false);
    if (materialized?.kind === "agent") return { launch: { run: materialized.run, token: materialized.token }, dueDelayRunId: null };
    if (materialized?.kind === "delay" && materialized.run.wake_at && materialized.run.wake_at <= now) {
      return { launch: null, dueDelayRunId: materialized.run.id };
    }
    return { launch: null, dueDelayRunId: null };
  }

  private insertComment(taskId: string, runId: string, actor: WorkflowActor, body: string, now: string): PendingComment {
    const comment: PendingComment = {
      id: newId("cmt"),
      task_id: taskId,
      stage_run_id: runId,
      actor_type: "agent",
      actor_name: actor.name,
      body,
      created_at: now,
    };
    this.store.collaboration.insertComment(comment);
    return comment;
  }

  private finishRun(task: TaskRow, stage: TaskStageRow, run: StageRunRow, actor: WorkflowActor, now: string, summary: string): void {
    const { store } = this;
    store.auth.revokeRunTokens(run.id, now);
    store.runs.updateStageRun(run.id, {
      status: "delivered",
      error: null,
      delivery_summary: summary,
      delivered_by: actor.name,
      finished_at: now,
      updated_at: now,
      auto_reject_parked: 0,
      reuse_baseline_json: null,
      resource_resume_json: null,
    });
    store.workflow.updateTaskStage(stage.id, { status: "delivered", updated_at: now });
    store.workflow.appendTaskEvent({
      type: "stage.delivered",
      taskId: task.id,
      projectId: task.project_id,
      stageId: stage.id,
      stageRunId: run.id,
      at: now,
      payload: { stageName: stage.name, summary },
    });
    store.events.markLaunchingEventsStarted(task.id, "started");
  }

  private retireRun(runId: string): void {
    this.host.advanceTurnGeneration(runId);
    this.host.forgetRun(runId);
  }

  private follow(
    task: TaskRow,
    comment: PendingComment,
    runId: string,
    summary: string,
    materialized: { launch: { run: StageRunRow; token: string } | null; dueDelayRunId: string | null },
    targetProjectId: string,
  ): DispatchFollow {
    return {
      taskId: task.id,
      originalProjectId: task.project_id,
      targetProjectId,
      comment,
      stageRunId: runId,
      summary,
      launch: materialized.launch,
      dueDelayRunId: materialized.dueDelayRunId,
      completed: null,
      closed: false,
      splitChildren: null,
    };
  }

  private assertExternalIdentityFree(task: TaskRow, targetProjectId: string): void {
    if (!task.external_namespace || !task.external_ref) return;
    const existing = this.store.tasks.findActiveTaskByExternalIdentity(targetProjectId, task.external_namespace, task.external_ref);
    if (existing && existing.id !== task.id) throw httpError(409, "external_identity_conflict", "workflow.external_identity_conflict");
  }

  private async settle(prepared: Prepared, responseFinished?: Promise<boolean>): Promise<DispatchOutcome> {
    const { store, host } = this;
    const follow = prepared.follow;
    if (!follow.closed) follow.lateUsage?.();
    this.retireRun(follow.stageRunId);
    publishComment(follow.comment);
    emitFolioEvent({
      type: "stage_delivered",
      taskId: follow.taskId,
      stageRunId: follow.stageRunId,
      at: follow.comment.created_at,
      payload: { summary: follow.summary },
    });
    const launch = follow.launch && !host.stopped() ? host.spawnAgent(follow.launch.run, follow.launch.token) : undefined;
    if (follow.completed) {
      emitFolioEvent({ type: "workflow.completed", taskId: follow.taskId, at: follow.comment.created_at });
      host.enqueueArchive(follow.taskId, follow.stageRunId, follow.completed.completionId, responseFinished);
    } else if (follow.closed) {
      emitFolioEvent({ type: "task.closed", taskId: follow.taskId, at: follow.comment.created_at });
      host.enqueueClose(follow.taskId);
    } else {
      host.enqueueArchive(follow.taskId, follow.stageRunId, null, responseFinished, launch);
    }
    let childResults: Array<Record<string, unknown>> | undefined;
    if (follow.splitChildren) {
      childResults = [];
      for (const child of follow.splitChildren) {
        if (!child.autoStart) {
          childResults.push({ id: child.id, projectId: child.projectId, started: false });
          continue;
        }
        try {
          await host.startWorkflow(child.id, { kind: "system", name: "Folio" }, { deferRemote: true });
          childResults.push({ id: child.id, projectId: child.projectId, started: true });
        } catch (error) {
          let message = error instanceof Error ? error.message : renderError("workflow.start_failed", "en");
          if (error instanceof HttpError) {
            const body = errorBody(error, AGENT_LANGUAGE, error instanceof ExternalHttpError);
            message = body.hint ? `${body.message} ${body.hint}` : body.message;
          }
          childResults.push({ id: child.id, projectId: child.projectId, started: false, startError: redactSensitiveText(message, host.knownSecrets()) });
        }
      }
    }
    if (!host.stopped()) {
      host.track((async () => {
        if (launch) {
          try {
            await launch;
          } catch (error: unknown) {
            console.error("[folio] launch", error instanceof Error ? error.name : "error");
          }
        }
        if (host.stopped()) return;
        if (follow.dueDelayRunId) {
          const delayRun = store.runs.getStageRun(follow.dueDelayRunId);
          if (delayRun?.status === "waiting_timer") {
            try {
              await host.deliverDueDelay(delayRun.task_id, delayRun.id, responseFinished);
            } catch (error: unknown) {
              if (!(error instanceof HttpError) || error.status !== 409) throw error;
              console.error("[folio] timer", `${error.status} ${error.code}`);
            }
          }
        }
        if (host.stopped()) return;
        if (host.wakeUnlockedAndDrain) {
          await host.wakeUnlockedAndDrain(follow.taskId, follow.originalProjectId, { deferRemote: true });
        } else {
          await host.evaluateBlockedDependents(follow.taskId);
          if (host.stopped()) return;
          await host.flushReadyWaits();
          if (host.stopped()) return;
          await host.drainWaitingSlots(follow.originalProjectId, { deferRemote: true });
        }
      })());
    }
    const fresh = store.tasks.getTask(follow.taskId);
    const task = fresh ?? requireTask(store, follow.taskId);
    return {
      action: prepared.action,
      task,
      commentId: follow.comment.id,
      ...prepared.result,
      ...(childResults ? { tasks: childResults } : {}),
    } as DispatchOutcome;
  }
}

function freezeDispatchWorktree(task: TaskRow, override: StartWorktree, target: ProjectRow): { worktree_enabled?: number; worktree_base?: string | null; worktree_frozen: number } {
  if (task.worktree_frozen !== 0) return { worktree_frozen: 1 };
  const enabled = override.enabled !== undefined
    ? (override.enabled == null ? target.worktree_enabled : override.enabled)
    : (task.worktree_enabled ?? target.worktree_enabled);
  const base = Object.hasOwn(override, "base")
    ? override.base ?? null
    : (task.worktree_base !== null ? task.worktree_base : target.worktree_base);
  return { worktree_enabled: enabled, worktree_base: base, worktree_frozen: 1 };
}

function frozenChildWorktree(worktree: StartWorktree, project: ProjectRow): { worktree_enabled: number; worktree_base: string | null } {
  const enabled = worktree.enabled !== undefined ? (worktree.enabled ?? project.worktree_enabled) : project.worktree_enabled;
  const base = Object.hasOwn(worktree, "base") ? worktree.base ?? null : project.worktree_base;
  return { worktree_enabled: enabled, worktree_base: base };
}

function redact(value: string, secrets: readonly string[]): string {
  return redactSensitiveText(value, secrets);
}