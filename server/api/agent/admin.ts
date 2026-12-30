import type { TaskListSort } from "@shared/dto/task.js";
import type { TokenPermission } from "@shared/token-permissions.js";
import { isTaskStatus } from "@shared/vocab.js";
import { renderError } from "@shared/errors.js";
import type { DeskAgentActor, FolioActor } from "../../actors.js";
import { assertTemplateStagePermissions } from "../../token-auth.js";
import { newId } from "../../crypto.js";
import { type FolioStore } from "../../store/index.js";
import { seedStandardWorkflowTemplate, type TemplateChangeAudit, type TemplateDeleteAudit, type TemplateDeleteResult } from "../../store/templates.js";
import type { TaskRow } from "../../store/tasks.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import type { DispatchSourceHeaders } from "../../domain/dispatch-env.js";
import type { AttachLabelSyncResult } from "../../domain/attach-session.js";
import type { WorkflowEngine } from "../../domain/workflow/engine.js";
import type { SessionWatchHandoffReceiptDto } from "@shared/dto/session-watches.js";
import type { SessionWatchService } from "../../domain/session-watches.js";
import { parseCreationWatchIntent } from "../../domain/session-watch-canonical.js";
import { parseAttachSessionBody } from "../shared/attach-session.js";
import { optionalTaskTemplateId } from "../../domain/templates/preference.js";
import { maxRejectsOf, parseCatalogConnectionId, parseStages, parseWorkflowFlag, rejectLimitPromptOf } from "../../domain/templates/stages.js";
import { createTaskLink, updateTaskLink } from "../../domain/task-links.js";
import { reconcileInboxNotificationTasks } from "../../domain/inbox-reconcile.js";
import { createTask, startTask } from "../../domain/tasks/service.js";
import { assertTaskNotClosed } from "../../domain/task-closure.js";
import { ExternalHttpError, HttpError, httpError } from "../../errors.js";
import { AGENT_LANGUAGE, errorBody } from "../../i18n.js";
import { optionalNextAction, requiredRunId, text } from "../../http/validate.js";
import type { PaseoBridge } from "../../paseo/bridge.js";
import { redactSensitiveText } from "../../redact.js";
import { schedulePendingAttachmentDeleteDrain, type AttachmentStorage } from "../../storage/attachments.js";
import { parseOptimisticVersion } from "../../optimistic-version.js";
import { updateWorkflowTemplateFromBody } from "../../template-change.js";
import { parseProjectModelCandidates, parseProjectPromptTemplate, parseProjectWorktreeEnabled, parseWorktreeBase, rejectRetiredSchedulingPolicy } from "../../project-fields.js";
import { assertCanDeleteProjectInTx, assertCanDeleteTemplateInTx, onProjectDeletedInTx, rejectRetiredResourceFields } from "../../domain/resource-pools/settings.js";
import { deletedTemplateOrThrow, finalizeTemplateDeletion } from "../../template-deletion.js";
import { parsePriorityFilter } from "../../priority.js";
import { parseTaskTypeFilter } from "../../task-types.js";
import { parseStartCustomization, parseWorkflowPatchBody, workflowPatchProtocolKey } from "../../workflow-patch-parse.js";
import { patchTaskWorkflow } from "../../domain/task-workflow.js";
import { assertProjectActive, assertProjectArchivable, assertProjectDeletable, resolveTaskProject } from "../../default-project.js";
import { assertTaskCreatePermissions } from "./permissions.js";
import { workflowActorFromAgent } from "../../task-event-http.js";
import { protectWebhookCapabilityWrite } from "../../domain/webhook-run-write.js";

export { agentTemplateAudit, auditOriginOf } from "../../template-change.js";

export type AdminOptions = {
  store: FolioStore;
  bridge: PaseoBridge;
  storage: AttachmentStorage;
  engine: WorkflowEngine;
  sessionWatches?: SessionWatchService;
};

export function createProject(store: FolioStore, body: Record<string, unknown>) {
  rejectRetiredSchedulingPolicy(body);
  rejectRetiredResourceFields(body);
  const now = new Date().toISOString();
  const row = {
    id: newId("prj"),
    name: text(body.name, "项目名", 1, 80),
    summary: text(body.summary ?? "", "简介", 0, 500),
    default_template_id: projectRef(store, body.defaultTemplateId, "template"),
    default_connection_id: projectRef(store, body.defaultConnectionId, "connection"),
    default_cwd: body.defaultCwd === undefined ? "" : text(body.defaultCwd, "默认目录", 0, 2000),
    worktree_base: parseWorktreeBase(body.worktreeBase) ?? null,
    worktree_enabled: parseProjectWorktreeEnabled(body.worktreeEnabled) ?? 1,
    default_model_candidates_json: JSON.stringify(parseProjectModelCandidates(body.defaultModelCandidates) ?? []),
    default_prompt_template: parseProjectPromptTemplate(body.defaultPromptTemplate) ?? "",
    created_at: now,
    updated_at: now,
  };
  store.tasks.insertProject(row);
  return store.tasks.getProject(row.id) ?? { ...row, version: 0, archived_at: null };
}

export async function updateProject(opts: AdminOptions, id: string, body: Record<string, unknown>) {
  rejectRetiredSchedulingPolicy(body);
  rejectRetiredResourceFields(body);
  const store = opts.store;
  const expectedVersion = parseOptimisticVersion(body.version);
  const name = body.name === undefined ? undefined : text(body.name, "项目名", 1, 80);
  const summary = body.summary === undefined ? undefined : text(body.summary, "简介", 0, 500);
  const defaultTemplateIdInput = body.defaultTemplateId === undefined ? undefined : optionalRefText(body.defaultTemplateId, "template");
  const defaultConnectionIdInput = body.defaultConnectionId === undefined ? undefined : optionalRefText(body.defaultConnectionId, "connection");
  const defaultCwd = body.defaultCwd === undefined ? undefined : text(body.defaultCwd, "默认目录", 0, 2000);
  const worktreeBase = parseWorktreeBase(body.worktreeBase);
  const worktreeEnabled = parseProjectWorktreeEnabled(body.worktreeEnabled);
  const defaultModelCandidates = parseProjectModelCandidates(body.defaultModelCandidates);
  const defaultPromptTemplate = parseProjectPromptTemplate(body.defaultPromptTemplate);
  if (body.archived !== undefined && typeof body.archived !== "boolean") {
    throw httpError(400, "bad_field", "project.archived_boolean");
  }
  const archived = body.archived;
  const now = new Date().toISOString();
  let prevDefaultConnectionId: string | null = null;
  const saved = store.transaction(() => {
    const fresh = store.tasks.getProject(id);
    if (!fresh) throw httpError(404, "not_found", "project.not_found");
    prevDefaultConnectionId = fresh.default_connection_id;
    if (fresh.version !== expectedVersion) {
      throw httpError(409, "conflict", "project.version_conflict");
    }
    if (archived === true) assertProjectArchivable(fresh.id);
    const defaultTemplateId = defaultTemplateIdInput === undefined ? undefined : verifyProjectRef(store, defaultTemplateIdInput, "template");
    const defaultConnectionId = defaultConnectionIdInput === undefined ? undefined : verifyProjectRef(store, defaultConnectionIdInput, "connection");
    const archivedAt = archived === true
      ? (fresh.archived_at ?? now)
      : archived === false
        ? null
        : fresh.archived_at;
    store.tasks.updateProject(fresh.id, {
      name: name === undefined ? fresh.name : name,
      summary: summary === undefined ? fresh.summary : summary,
      default_template_id: defaultTemplateId === undefined ? fresh.default_template_id : defaultTemplateId,
      default_connection_id: defaultConnectionId === undefined ? fresh.default_connection_id : defaultConnectionId,
      default_cwd: defaultCwd === undefined ? fresh.default_cwd : defaultCwd,
      worktree_base: worktreeBase,
      worktree_enabled: worktreeEnabled,
      default_model_candidates_json: defaultModelCandidates === undefined ? fresh.default_model_candidates_json : JSON.stringify(defaultModelCandidates),
      default_prompt_template: defaultPromptTemplate === undefined ? fresh.default_prompt_template : defaultPromptTemplate,
      archived_at: archivedAt,
      updated_at: now,
    });
    const row = store.tasks.getProject(fresh.id);
    if (!row) throw httpError(404, "not_found", "project.not_found");
    return row;
  });
  if (saved.default_connection_id !== prevDefaultConnectionId) {
    await opts.engine.drainWaitingSlots(saved.id, { deferRemote: true }).catch((error: unknown) => {
      console.error("[folio] slot", error instanceof Error ? error.name : "error");
    });
  }
  return saved;
}

export async function deleteProject(opts: AdminOptions, id: string): Promise<void> {
  const now = new Date().toISOString();
  const dependents = opts.store.transaction(() => {
    const current = opts.store.tasks.getProject(id);
    if (!current) throw httpError(404, "not_found", "project.not_found");
    assertProjectDeletable(current.id);
    assertCanDeleteProjectInTx(opts.store, current.id);
    const deps = opts.store.tasks.listTasks({ projectId: current.id }).flatMap((task) => opts.engine.dependentTaskIds(task.id));
    opts.store.tasks.deleteProject(current.id);
    onProjectDeletedInTx(opts.store, current.id, now);
    return [...new Set(deps)];
  });
  schedulePendingAttachmentDeleteDrain(opts.store.collaboration, opts.storage);
  await opts.engine.wakeTasks(dependents, { deferRemote: true }).catch((error: unknown) => {
    console.error("[folio] wake", error instanceof Error ? error.name : "error");
  });
  await opts.engine.drainWaitingSlots(id, { deferRemote: true }).catch((error: unknown) => {
    console.error("[folio] slot", error instanceof Error ? error.name : "error");
  });
}

export function createTemplate(
  store: FolioStore,
  body: Record<string, unknown>,
  audit?: TemplateChangeAudit,
  permissions?: ReadonlySet<TokenPermission>,
) {
  rejectRetiredResourceFields(body);
  const now = new Date().toISOString();
  const id = newId("tpl");
  const stages = parseStages(body.stages, { store });
  assertTemplateStagePermissions(permissions, [], stages);
  store.templates.insertWorkflowTemplate({
    id,
    name: text(body.name, "模板名", 1, 80),
    description: body.description === undefined ? "" : text(body.description, "模板说明", 0, 2000),
    catalog_connection_id: body.catalogConnectionId === undefined ? null : parseCatalogConnectionId(store, body.catalogConnectionId),
    max_rejects: maxRejectsOf(body.maxRejects),
    reject_limit_prompt: rejectLimitPromptOf(body.rejectLimitPrompt),
    archive_agent_on_stage_deliver: parseWorkflowFlag(body, "archiveAgentOnStageDeliver"),
    archive_workspace_on_workflow_complete: parseWorkflowFlag(body, "archiveWorkspaceOnWorkflowComplete"),
    reuse_stage_agent: parseWorkflowFlag(body, "reuseStageAgent") ?? 1,
    created_at: now,
    updated_at: now,
  }, stages, audit);
  const row = store.templates.getWorkflowTemplate(id);
  if (!row) throw httpError(500, "internal", "template.row_missing");
  return row;
}

export function updateTemplate(
  store: FolioStore,
  id: string,
  body: Record<string, unknown>,
  audit?: TemplateChangeAudit,
  permissions?: ReadonlySet<TokenPermission>,
) {
  return updateWorkflowTemplateFromBody(store, id, body, audit, { requireCatalogConnection: false, permissions });
}

export function deleteTemplate(store: FolioStore, id: string, audit: TemplateDeleteAudit): TemplateDeleteResult {
  const committed = store.transaction(() => {
    assertCanDeleteTemplateInTx(store, id);
    return deletedTemplateOrThrow(store.templates.deleteWorkflowTemplate(id, audit));
  });
  return finalizeTemplateDeletion(committed, audit);
}

export function seedTemplates(store: FolioStore) {
  const seeded = seedStandardWorkflowTemplate(store.templates);
  const row = store.templates.getWorkflowTemplate(seeded.id);
  if (!row) throw httpError(500, "internal", "template.preset_missing");
  return { row, created: seeded.created };
}

export type CreateTaskOutcome = {
  task: TaskRow;
  started: boolean;
  startError?: string;
  run?: StageRunRow;
  skippedStageIds?: string[];
  labelSync?: AttachLabelSyncResult;
  creationWatch?: SessionWatchHandoffReceiptDto;
};

class ReplayCreationProofSignal {
  constructor(readonly proof: import("../../store/session-watch-handoffs.js").SessionWatchHandoffRow) {}
}

export async function createTaskAndMaybeStart(
  opts: AdminOptions,
  actor: DeskAgentActor,
  body: Record<string, unknown>,
  options?: { dispatchSource?: DispatchSourceHeaders; allowCreationWatchIntent?: boolean },
): Promise<CreateTaskOutcome> {
  rejectRetiredResourceFields(body);
  assertTaskCreatePermissions(actor, body);
  if (body.autoStart !== undefined && typeof body.autoStart !== "boolean") {
    throw httpError(400, "bad_field", "project.auto_start_boolean");
  }
  if (body.creationWatchIntent !== undefined && !options?.allowCreationWatchIntent) {
    throw httpError(400, "bad_field", "agent.session_watch_creation_intent_forbidden");
  }
  const rawIntent = body.creationWatchIntent !== undefined
    ? parseCreationWatchIntent(body.creationWatchIntent, Date.now())
    : null;
  const intent = rawIntent?.wakeEnabled ? rawIntent : null;
  if (intent && opts.sessionWatches) {
    opts.sessionWatches.handoff.precheckCreationIntent(actor, intent);
    const existingProof = opts.sessionWatches.handoff.findExistingCreationProof(actor.tokenId, intent, body);
    if (existingProof) {
      return replayExistingCreationProof(opts, actor, body, existingProof, options?.dispatchSource);
    }
  }
  const checkExistingProofInTx = intent && opts.sessionWatches
    ? () => {
      const existing = opts.sessionWatches!.handoff.findExistingCreationProof(actor.tokenId, intent, body);
      if (existing) throw new ReplayCreationProofSignal(existing);
    }
    : undefined;
  if (body.attachSession !== undefined && body.attachSession !== null) {
    if (typeof body.attachSession !== "object" || Array.isArray(body.attachSession)) {
      throw httpError(400, "bad_field", "session.attach_object");
    }
    if (body.autoStart === false) {
      throw httpError(400, "bad_field", "session.attach_auto_start_conflict");
    }
    if (body.stages !== undefined || body.stagePatches !== undefined) {
      throw httpError(400, "bad_field", "session.attach_custom_conflict");
    }
    const attachInput = parseAttachSessionBody(body.attachSession as Record<string, unknown>, { forCreate: true });
    let capturedProof: { handoffId: string; result: "accepted" | "ignored" | "pending"; reason: string | null; tokenInvalidationGen: number; taskId: string; startPhase: "not_started" | "pending_start" | "starting" | "started" | "start_failed_kept" | "aborted_deleted" | null } | null = null;
    let attached;
    try {
      attached = await opts.engine.createTaskAndAttachSession(
        workflowActorFromAgent(actor),
        body,
        attachInput,
        {
          allowCreationWatchIntent: options?.allowCreationWatchIntent,
          ...(checkExistingProofInTx ? { beforeInsertInTx: checkExistingProofInTx } : {}),
          ...(intent && opts.sessionWatches ? {
            beforeAttachInTx: (info) => {
              const selfAttached = info.serverId === intent.serverId && info.agentId === intent.paseoAgentId;
              const intentConnId = intent.connectionId ?? null;
              const intentConn = intentConnId ? opts.store.connections.getConnection(intentConnId) : null;
              const row = opts.sessionWatches!.handoff.captureCreationProofInTx({
                tokenId: actor.tokenId,
                tokenExpiresAt: actor.expiresAt,
                taskId: info.taskId,
                intent,
                createBody: body,
                connectionId: intentConnId,
                endpointGeneration: intentConn?.endpoint_generation ?? 0,
                autoStart: true,
                attached: true,
                selfAttached,
              });
              capturedProof = {
                handoffId: row.handoff_id,
                result: row.result === "accepted" || row.result === "ignored" ? row.result : "pending",
                reason: row.reason,
                tokenInvalidationGen: row.token_invalidation_gen,
                taskId: info.taskId,
                startPhase: row.start_phase,
              };
            },
          } : {}),
        },
      );
    } catch (error) {
      if (error instanceof ReplayCreationProofSignal) {
        return replayExistingCreationProof(opts, actor, body, error.proof, options?.dispatchSource);
      }
      throw error;
    }
    return {
      task: attached.task,
      run: attached.run,
      started: true,
      skippedStageIds: attached.skippedStageIds,
      labelSync: attached.labelSync,
      ...(capturedProof ? { creationWatch: capturedProof } : {}),
    };
  }
  const custom = parseStartCustomization(body);
  if (custom && body.autoStart !== true) {
    throw httpError(400, "bad_field", "project.custom_workflow_start_only");
  }
  if (custom?.mode === "patches" && !optionalTaskTemplateId(body.templateId)) {
    const project = resolveTaskProject(opts.store, body.projectId);
    assertProjectActive(project);
    if (!project?.default_template_id) {
      throw httpError(400, "no_template", "template.none_available");
    }
    opts.store.workflow.requireTaskTemplate(project.default_template_id);
  }
  let capturedProof: { id: string; handoffId: string; result: "accepted" | "ignored" | "pending"; reason: string | null; tokenInvalidationGen: number; startPhase: "not_started" | "pending_start" | "starting" | "started" | "start_failed_kept" | "aborted_deleted" | null } | null = null;
  let task: TaskRow;
  try {
    task = createTask(opts.store, actor, body, {
      allowCreationWatchIntent: options?.allowCreationWatchIntent,
      ...(checkExistingProofInTx ? { beforeInsertInTx: checkExistingProofInTx } : {}),
      ...(intent && opts.sessionWatches ? {
        beforeReconcileInTx: (inserted) => {
          const connId = intent.connectionId ?? null;
          const conn = connId ? opts.store.connections.getConnection(connId) : null;
          const row = opts.sessionWatches!.handoff.captureCreationProofInTx({
            tokenId: actor.tokenId,
            tokenExpiresAt: actor.expiresAt,
            taskId: inserted.id,
            intent,
            createBody: body,
            connectionId: connId,
            endpointGeneration: conn?.endpoint_generation ?? 0,
            autoStart: body.autoStart === true,
          });
          capturedProof = {
            id: row.id,
            handoffId: row.handoff_id,
            result: row.result === "accepted" || row.result === "ignored" ? row.result : "pending",
            reason: row.reason,
            tokenInvalidationGen: row.token_invalidation_gen,
            startPhase: row.start_phase,
          };
        },
      } : {}),
    });
  } catch (error) {
    if (error instanceof ReplayCreationProofSignal) {
      return replayExistingCreationProof(opts, actor, body, error.proof, options?.dispatchSource);
    }
    throw error;
  }
  const proofInfo = capturedProof as { id: string; handoffId: string; result: "accepted" | "ignored" | "pending"; reason: string | null; tokenInvalidationGen: number; startPhase: "not_started" | "pending_start" | "starting" | "started" | "start_failed_kept" | "aborted_deleted" | null } | null;
  if (body.autoStart !== true) {
    return {
      task,
      started: false,
      ...(proofInfo ? { creationWatch: { handoffId: proofInfo.handoffId, result: proofInfo.result, reason: proofInfo.reason, tokenInvalidationGen: proofInfo.tokenInvalidationGen, taskId: task.id, startPhase: proofInfo.startPhase } } : {}),
    };
  }
  if (proofInfo && opts.sessionWatches) {
    const claimedStart = opts.sessionWatches.handoff.casStartPhase(proofInfo.id, "pending_start", "starting");
    if (!claimedStart) {
      return {
        task,
        started: false,
        startError: "Task start is already in progress with an unknown outcome; refusing to restart.",
        creationWatch: { handoffId: proofInfo.handoffId, result: proofInfo.result, reason: proofInfo.reason, tokenInvalidationGen: proofInfo.tokenInvalidationGen, taskId: task.id, startPhase: "starting" as const },
      };
    }
  }
  try {
    await startTask(opts, workflowActorFromAgent(actor), task.id, body, { allowCustom: true, ...(options?.dispatchSource ? { dispatchSource: options.dispatchSource } : {}) });
  } catch (error) {
    if (error instanceof HttpError && (error.status === 403 || (custom && (error.status === 400 || error.status === 409)))) {
      opts.store.transaction(() => {
        if (proofInfo && opts.sessionWatches) opts.sessionWatches.handoff.abortCreationProof(proofInfo.id, "creation_aborted");
        opts.store.tasks.deleteTask(task.id);
      });
      throw error;
    }
    if (proofInfo && opts.sessionWatches) opts.sessionWatches.handoff.casStartPhase(proofInfo.id, "starting", "start_failed_kept");
    const latest = opts.store.tasks.getTask(task.id) ?? task;
    if (error instanceof HttpError && error.code === "no_template") {
      return {
        task: latest,
        started: false,
        ...(proofInfo ? { creationWatch: { handoffId: proofInfo.handoffId, result: proofInfo.result, reason: proofInfo.reason, tokenInvalidationGen: proofInfo.tokenInvalidationGen, taskId: task.id, startPhase: "start_failed_kept" as const } } : {}),
      };
    }
    return {
      task: latest,
      started: false,
      startError: startFailureText(opts, error),
      ...(proofInfo ? { creationWatch: { handoffId: proofInfo.handoffId, result: proofInfo.result, reason: proofInfo.reason, tokenInvalidationGen: proofInfo.tokenInvalidationGen, taskId: task.id, startPhase: "start_failed_kept" as const } } : {}),
    };
  }
  const latest = opts.store.tasks.getTask(task.id) ?? task;
  if (latest.workflow_state === "failed") {
    if (proofInfo && opts.sessionWatches) opts.sessionWatches.handoff.casStartPhase(proofInfo.id, "starting", "start_failed_kept");
    return {
      task: latest,
      started: false,
      startError: failedStartReason(opts, latest.id),
      ...(proofInfo ? { creationWatch: { handoffId: proofInfo.handoffId, result: proofInfo.result, reason: proofInfo.reason, tokenInvalidationGen: proofInfo.tokenInvalidationGen, taskId: task.id, startPhase: "start_failed_kept" as const } } : {}),
    };
  }
  if (proofInfo && opts.sessionWatches) opts.sessionWatches.handoff.casStartPhase(proofInfo.id, "starting", "started");
  return {
    task: latest,
    started: true,
    ...(proofInfo ? { creationWatch: { handoffId: proofInfo.handoffId, result: proofInfo.result, reason: proofInfo.reason, tokenInvalidationGen: proofInfo.tokenInvalidationGen, taskId: task.id, startPhase: "started" as const } } : {}),
  };
}

async function replayExistingCreationProof(
  opts: AdminOptions,
  actor: DeskAgentActor,
  body: Record<string, unknown>,
  proof: import("../../store/session-watch-handoffs.js").SessionWatchHandoffRow,
  dispatchSource: DispatchSourceHeaders | undefined,
): Promise<CreateTaskOutcome> {
  const receipt: SessionWatchHandoffReceiptDto = {
    handoffId: proof.handoff_id,
    result: proof.result === "accepted" || proof.result === "ignored" ? proof.result : "pending",
    reason: proof.reason,
    tokenInvalidationGen: proof.token_invalidation_gen,
    taskId: proof.task_id,
    startPhase: proof.start_phase,
  };
  const taskId = proof.task_id ?? "";
  const task = taskId ? opts.store.tasks.getTask(taskId) : null;
  if (!task || proof.start_phase === "aborted_deleted") {
    throw httpError(409, "conflict", "agent.session_watch_handoff_conflict");
  }
  if (proof.start_phase === "pending_start" && opts.sessionWatches) {
    const custom = parseStartCustomization(body);
    const claimed = opts.sessionWatches.handoff.casStartPhase(proof.id, "pending_start", "starting");
    if (!claimed) {
      return { task, started: false, startError: "Task start is already in progress with an unknown outcome; refusing to restart.", creationWatch: { ...receipt, startPhase: "starting" } };
    }
    try {
      await startTask(opts, workflowActorFromAgent(actor), task.id, body, { allowCustom: true, ...(dispatchSource ? { dispatchSource } : {}) });
    } catch (error) {
      if (error instanceof HttpError && (error.status === 403 || (custom && (error.status === 400 || error.status === 409)))) {
        opts.store.transaction(() => {
          opts.sessionWatches!.handoff.abortCreationProof(proof.id, "creation_aborted");
          opts.store.tasks.deleteTask(task.id);
        });
        throw error;
      }
      opts.sessionWatches.handoff.casStartPhase(proof.id, "starting", "start_failed_kept");
      const latest = opts.store.tasks.getTask(task.id) ?? task;
      return { task: latest, started: false, startError: startFailureText(opts, error), creationWatch: { ...receipt, startPhase: "start_failed_kept" } };
    }
    const latest = opts.store.tasks.getTask(task.id) ?? task;
    if (latest.workflow_state === "failed") {
      opts.sessionWatches.handoff.casStartPhase(proof.id, "starting", "start_failed_kept");
      return { task: latest, started: false, startError: failedStartReason(opts, latest.id), creationWatch: { ...receipt, startPhase: "start_failed_kept" } };
    }
    opts.sessionWatches.handoff.casStartPhase(proof.id, "starting", "started");
    return { task: latest, started: true, creationWatch: { ...receipt, startPhase: "started" } };
  }
  if (proof.start_phase === "starting") {
    return { task, started: false, startError: "Task start is already in progress with an unknown outcome; refusing to restart.", creationWatch: receipt };
  }
  return { task, started: proof.start_phase === "started", creationWatch: receipt };
}

export function patchTaskForActor(store: FolioStore, actor: FolioActor, taskId: string, body: Record<string, unknown>) {
  if (actor.kind === "run" && actor.taskId !== taskId) {
    throw httpError(403, "forbidden", "agent.stage_token_modify_own_task");
  }
  const input = protectWebhookCapabilityWrite(store, actor.kind === "run" ? actor.stageRunId : null, body, workflowPatchProtocolKey);
  return patchTaskWorkflow(store, taskId, parseWorkflowPatchBody(input, actor.kind === "run"), actor.kind === "run"
    ? { kind: "run", name: actor.name, taskId: actor.taskId, stageRunId: actor.stageRunId, tokenId: actor.tokenId }
    : { kind: "admin", name: actor.name, permissions: actor.permissionSet });
}

export async function approveTaskStage(opts: AdminOptions, actor: DeskAgentActor, taskId: string, stageId: string, body: Record<string, unknown>): Promise<TaskRow> {
  const task = requireTask(opts.store, taskId);
  assertTaskNotClosed(task);
  const summary = body.summary === undefined ? "" : text(body.summary, "交付摘要", 0, 20000);
  const nextAction = optionalNextAction(body.nextAction);
  const expectedRunId = requiredRunId(body.expectedRunId);
  await opts.engine.approveStage(task.id, stageId, {
    kind: "agent",
    name: actor.name,
    allowWorkflowAdmin: true,
    allowHumanStage: actor.canApproveHumanStages,
    allowTasksAccept: actor.permissionSet.has("tasks:accept"),
    tokenPermissions: actor.permissionSet,
  }, { summary, nextAction, expectedRunId });
  return opts.store.tasks.getTask(task.id) ?? task;
}

export async function rejectTaskStage(opts: AdminOptions, actor: DeskAgentActor, taskId: string, stageId: string, body: Record<string, unknown>): Promise<TaskRow> {
  const task = requireTask(opts.store, taskId);
  assertTaskNotClosed(task);
  const expectedRunId = requiredRunId(body.expectedRunId);
  if (task.current_stage_id !== stageId) throw httpError(409, "not_current", "stage.send_back_current_only");
  const targetStageId = body.targetStageId === undefined || body.targetStageId === null || body.targetStageId === ""
    ? stageId
    : text(body.targetStageId, "打回阶段", 1, 80);
  const reason = text(body.reason, "打回原因", 1, 4000);
  const nextAction = optionalNextAction(body.nextAction);
  await opts.engine.rejectStage(task.id, targetStageId, {
    kind: "agent",
    name: actor.name,
    allowWorkflowAdmin: true,
    allowBriefsDecide: actor.permissionSet.has("briefs:decide"),
    tokenPermissions: actor.permissionSet,
  }, { reason, nextAction, expectedRunId });
  return opts.store.tasks.getTask(task.id) ?? task;
}

export async function createLink(opts: AdminOptions, actor: DeskAgentActor, taskId: string, body: Record<string, unknown>) {
  const created = opts.store.transaction(() => {
    const row = createTaskLink(opts.store, actor.name, taskId, body, { allowIncoming: false });
    if (row.relation === "blocks") reconcileInboxNotificationTasks(opts.store, [row.target_task_id]);
    return row;
  });
  if (created.relation === "blocks" && opts.store.tasks.getTask(created.target_task_id)?.workflow_state === "waiting_slot") {
    await opts.engine.drainWaitingSlots(undefined, { deferRemote: true }).catch((error: unknown) => {
      console.error("[folio] slot", error instanceof Error ? error.name : "error");
    });
  }
  return created;
}

export async function updateLink(opts: AdminOptions, taskId: string, linkId: string, body: Record<string, unknown>) {
  const { previous, updated } = opts.store.transaction(() => {
    const changed = updateTaskLink(opts.store, taskId, linkId, body, { allowUnlockOnly: false });
    if (changed.previous.relation === "blocks" || changed.updated.relation === "blocks") {
      reconcileInboxNotificationTasks(opts.store, [changed.updated.target_task_id]);
    }
    return changed;
  });
  if (previous.relation === "blocks" || updated.relation === "blocks") {
    await opts.engine.wakeTasks([updated.target_task_id], { deferRemote: true }).catch((error: unknown) => {
      console.error("[folio] wake", error instanceof Error ? error.name : "error");
    });
    if (updated.relation === "blocks" && opts.store.tasks.getTask(updated.target_task_id)?.workflow_state === "waiting_slot") {
      await opts.engine.drainWaitingSlots(undefined, { deferRemote: true }).catch((error: unknown) => {
        console.error("[folio] slot", error instanceof Error ? error.name : "error");
      });
    }
  }
  return updated;
}

export async function deleteLink(opts: AdminOptions, taskId: string, linkId: string): Promise<void> {
  const task = requireTask(opts.store, taskId);
  const link = opts.store.tasks.getTaskLink(linkId);
  if (!link || (link.source_task_id !== task.id && link.target_task_id !== task.id)) {
    throw httpError(404, "not_found", "link.not_found");
  }
  const downstream = link.relation === "blocks" ? link.target_task_id : null;
  opts.store.transaction(() => {
    opts.store.tasks.deleteTaskLink(link.id);
    if (downstream) reconcileInboxNotificationTasks(opts.store, [downstream]);
  });
  if (downstream) {
    await opts.engine.wakeTasks([downstream], { deferRemote: true }).catch((error: unknown) => {
      console.error("[folio] wake", error instanceof Error ? error.name : "error");
    });
  }
}

export function filteredTasks(store: FolioStore, query: {
  projectId?: string;
  status?: string;
  activeOnly?: boolean;
  finishedOnly?: boolean;
  q?: string;
  priority?: string;
  taskTypeId?: string;
  sort?: TaskListSort;
  summary?: boolean;
  limit?: number;
  offset?: number;
}): TaskRow[] {
  if (query.status && !isTaskStatus(query.status)) throw httpError(400, "bad_status", "task.unknown_status");
  return store.tasks.listTasks({
    projectId: query.projectId,
    status: query.status,
    activeOnly: query.activeOnly,
    finishedOnly: query.finishedOnly,
    q: query.q,
    priority: parsePriorityFilter(query.priority),
    taskTypeId: parseTaskTypeFilter(store, query.taskTypeId),
    sort: query.sort,
    summary: query.summary,
    limit: query.limit,
    offset: query.offset,
  });
}

function requireTask(store: FolioStore, id: string): TaskRow {
  const task = store.tasks.getTask(id);
  if (!task) throw httpError(404, "not_found", "task.not_found");
  return task;
}

function optionalRefText(value: unknown, kind: "template" | "connection"): string | null {
  if (value == null || value === "") return null;
  return text(value, kind === "template" ? "默认模板" : "默认连接", 1, 80);
}

function verifyProjectRef(store: FolioStore, id: string | null, kind: "template" | "connection"): string | null {
  if (id === null) return null;
  if (kind === "template") {
    if (!store.templates.getWorkflowTemplate(id)) throw httpError(400, "bad_template", "template.not_found");
    if (store.templates.listWorkflowStages(id).length === 0) throw httpError(400, "empty_template", "template.no_stages_default");
  }
  if (kind === "connection" && !store.connections.getConnection(id)) throw httpError(400, "bad_connection", "connection.not_found");
  return id;
}

function projectRef(store: FolioStore, value: unknown, kind: "template" | "connection"): string | null {
  return verifyProjectRef(store, optionalRefText(value, kind), kind);
}

function startFailureText(opts: AdminOptions, error: unknown): string {
  let raw = error instanceof Error ? error.message : renderError("workflow.start_failed", "en");
  if (error instanceof HttpError) {
    const body = errorBody(error, AGENT_LANGUAGE, error instanceof ExternalHttpError);
    raw = body.hint ? `${body.message} ${body.hint}` : body.message;
  }
  return redactSensitiveText(raw, opts.bridge.knownSecrets());
}

function failedStartReason(opts: AdminOptions, taskId: string): string {
  const reason = [...opts.store.runs.listStageRuns(taskId)].reverse().find((run) => run.error)?.error;
  return redactSensitiveText(reason || renderError("workflow.start_failed", "en"), opts.bridge.knownSecrets());
}
