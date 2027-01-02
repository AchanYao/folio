import type { FolioActor } from "../../actors.js";
import {
  approveTaskStage,
  createLink,
  createProject,
  createTaskAndMaybeStart,
  createTemplate,
  deleteLink,
  deleteTemplate,
  patchTaskForActor,
  rejectTaskStage,
  updateProject,
  updateTemplate,
  agentTemplateAudit,
  auditOriginOf,
  type AdminOptions,
} from "./admin.js";
import { startTask, updateTask } from "../../domain/tasks/service.js";
import {
  addEvidenceForActor,
  addTaskComment,
  updateCommentStatusForActor,
  deliverForActor,
  linkedTaskContext,
  readStageRuns,
  readTaskComments,
  readTaskContext,
} from "./ops.js";
import { requireTaskAccess } from "./task-access.js";
import { addArtifactForActor } from "./artifact-writes.js";
import { assertToolArgs } from "./mcp-schemas.js";
import type { DispatchSourceHeaders } from "../../domain/dispatch-env.js";
import type { TargetSourceHeaders } from "../../domain/session-watch-target.js";
import type { StageContextHeaders } from "./stage-attribution.js";
import { resolveDefaultedStageRunForWrite } from "./stage-task-context.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import { parseConnectionListQuery, presentAgentConnections } from "./connections.js";
import { queryAgentSchedules, queryAgentTasks, queryAgentTemplates } from "./list-projection.js";
import { ingestFromBody, planInboundEventFromBody } from "../../domain/events.js";
import { assertSetupHistoryScenario, requireTokenPermissions } from "./permissions.js";
import { workflowActorFromAgent } from "../../task-event-http.js";
import { buildInbox } from "../../domain/inbox.js";
import { computeProjectInsights, parseIncludeArchivedFlag, parseInsightsParams } from "../../domain/insights.js";
import { rejectRetiredResourceFields } from "../../domain/resource-pools/settings.js";
import { migrateTaskTemplate, previewTaskTemplateMigration } from "../../domain/template-migration.js";
import { migrateTemplateTasks } from "../../domain/template-batch-migration.js";
import { checkTemplatePrompts } from "../../domain/templates/prompt-check.js";
import { drainTaskProjects } from "../../domain/stage-slot.js";
import { presentSetupProposal, setupContext, submitSetupProposal } from "../../domain/setup-proposal.js";
import { getTaskReviewBrief, submitReviewBrief } from "../../domain/review-briefs.js";
import { listSetupHistory, readSetupHistorySession } from "../../domain/setup-history.js";
import { createOrReuseSetupTask } from "../../domain/setup-task.js";
import { dispatchContext } from "../../domain/task-dispatch-context.js";
import { readDispatchConfig, saveDispatchConfig } from "../../dispatch-settings.js";
import { assertDispatchAdminActor, assertDispatchRunActor, dispatchConnectionStatus } from "./dispatch-access.js";
import { httpError } from "../../errors.js";
import { requiredText } from "../../http/validate.js";
import {
  presentArtifact,
  presentAttachSession,
  presentCloseTaskResult,
  presentComment,
  presentExternalEvent,
  presentExternalEventIngest,
  presentProject,
  presentProjects,
  presentRunTaskContentUpdate,
  presentStageRun,
  presentTask,
  presentTaskLink,
  presentTaskStages,
  presentTaskType,
  presentTemplate,
} from "../present.js";
import { createRole, deleteRole, getRoleReferences, presentRole, resolveRoleIdArg, updateRole } from "../../roles.js";
import { callPromptTemplateTool } from "./mcp-prompt-templates.js";
import { PROMPT_TEMPLATE_TOOL_SCHEMAS } from "./mcp-prompt-template-schemas.js";
import { parseAttachSessionBody } from "../shared/attach-session.js";
import { createTaskType, updateTaskType } from "../../task-types.js";
import { presentSchedulingSettings, saveSchedulingSettings } from "../../scheduling-settings.js";
import { readTimeoutPolicy, saveTimeoutPolicy } from "../../timeout-settings.js";
import { readRedactor, redactLabelSync } from "../../read-redact.js";
import {
  diagnoseModelSwitch,
  listModelSwitchEvents,
  readModelSwitchConfig,
  saveModelSwitchConfig,
} from "../../model-switch.js";

export async function callTool(
  opts: AdminOptions,
  actor: FolioActor,
  name: string,
  args: Record<string, unknown>,
  deliveryResponse?: Promise<boolean>,
  contextHeaders?: StageContextHeaders,
  dispatchSource?: DispatchSourceHeaders,
  defaultedStageRun?: StageRunRow | null,
  sessionSourceHeaders?: TargetSourceHeaders,
): Promise<unknown> {
  if (name === "reject_stage" && actor.kind === "run") {
    taskIdOf(actor, args);
    await opts.engine.rejectByRunToken(actor, { reason: args.reason, nextAction: args.nextAction, targetStageId: args.targetStageId });
    const task = opts.store.tasks.getTask(actor.taskId);
    if (!task) throw httpError(404, "not_found", "task.not_found");
    return { task: presentTask(task) };
  }
  if (name === "update_task" && actor.kind === "run") {
    taskIdOf(actor, args);
    const body = { ...args };
    delete body.taskId;
    return presentRunTaskContentUpdate(await opts.engine.updateTaskContentByRun(actor, body));
  }
  assertToolArgs(name, args, actor.kind !== "run");
  if (name === "get_task_context") return readTaskContext(opts.store, actor, taskIdOf(actor, args), args);
  if (name === "get_task_comments") return readTaskComments(opts.store, actor, taskIdOf(actor, args), args);
  if (name === "get_stage_runs") {
    return readStageRuns(opts.store, actor, taskIdOf(actor, args), {
      runId: args.runId,
      limit: args.limit,
      beforeId: args.beforeId,
      full: args.full,
    });
  }
  if (name === "get_linked_task") {
    const linkedTaskId = requiredText(args.linkedTaskId, "linkedTaskId");
    return linkedTaskContext(opts.store, actor, taskIdOf(actor, args), linkedTaskId, args.mode);
  }
  if (name === "add_comment") {
    const redactor = readRedactor(opts.store);
    const result = addTaskComment(opts.store, actor, taskIdOf(actor, args), args, redactor.secrets, contextHeaders);
    return { comment: presentComment(result.comment, redactor) };
  }
  if (name === "update_comment_status") {
    const { taskId: _taskId, commentId, ...patch } = args;
    void _taskId;
    const redactor = readRedactor(opts.store);
    return {
      comment: presentComment(updateCommentStatusForActor(
        opts.store, actor, taskIdOf(actor, args), requiredText(commentId, "评论"), patch,
      ), redactor),
    };
  }
  if (name === "add_artifact") {
    return { artifact: presentArtifact(addArtifactForActor(opts.store, actor, taskIdOf(actor, args), args)) };
  }
  if (name === "add_evidence") return addEvidenceForActor(opts.store, actor, taskIdOf(actor, args), args, contextHeaders);
  if (name === "submit_review_brief") {
    const taskId = taskIdOf(actor, args);
    return submitReviewBrief(opts.store, taskId, actor, args, defaultedStageRun
      ? {
          resolveDefaultRunId: (task) => resolveDefaultedStageRunForWrite(opts.store, task, args.stageRunId, defaultedStageRun).stageRunId ?? "",
        }
      : undefined);
  }
  if (name === "get_review_brief") {
    const taskId = taskIdOf(actor, args);
    requireTaskAccess(opts.store, taskId, actor);
    let briefId: string | undefined;
    if (args.briefId !== undefined && args.briefId !== null && args.briefId !== "") {
      if (typeof args.briefId !== "string" || !args.briefId.trim()) {
        throw httpError(400, "bad_field", "review_brief.not_found");
      }
      briefId = args.briefId.trim();
    }
    let rev: number | undefined;
    if (args.rev !== undefined && args.rev !== null) {
      if (typeof args.rev !== "number" || !Number.isSafeInteger(args.rev) || args.rev < 1) {
        throw httpError(400, "bad_field", "review_brief.bad_rev");
      }
      rev = args.rev;
    }
    let annotationFilter: "all" | "open" | "addressed" | undefined;
    if (args.annotationFilter !== undefined && args.annotationFilter !== null && args.annotationFilter !== "") {
      if (args.annotationFilter !== "all" && args.annotationFilter !== "open" && args.annotationFilter !== "addressed") {
        throw httpError(400, "bad_field", "review_brief.bad_filter");
      }
      annotationFilter = args.annotationFilter;
    }
    return { brief: getTaskReviewBrief(opts.store, taskId, { briefId, rev, annotationFilter }) };
  }
  if (name === "deliver_stage") {
    const secrets = opts.store.knownSecrets();
    return { task: presentTask(await deliverForActor(opts.store, opts.engine, actor, taskIdOf(actor, args), args, deliveryResponse, secrets, defaultedStageRun)) };
  }
  if (name === "wait_for_task_events") return opts.engine.declareStageWait(taskIdOf(actor, args), workflowActor(actor), args);
  if (name === "spawn_child_tasks") return opts.engine.spawnChildTasks(taskIdOf(actor, args), workflowActor(actor), args);
  if (name === "patch_task_workflow" && actor.kind === "run") {
    const result = patchTaskForActor(opts.store, actor, taskIdOf(actor, args), args);
    await opts.engine.drainWaitingSlots(result.task.project_id);
    return { task: presentTask(result.task), stages: presentTaskStages(opts.store, result.stages, { redactResources: true }) };
  }
  if (name === "get_setup_context" || name === "submit_setup_proposal") {
    const taskId = taskIdOf(actor, args);
    const secrets = opts.store.knownSecrets();
    const redactResources = !(actor.kind === "agent" && actor.permissionSet.has("config:read"));
    if (name === "get_setup_context") {
      return setupContext(opts.store, taskId, (connectionId) => {
        try {
          return opts.bridge.viewOne(connectionId).connection;
        } catch {
          return "unknown";
        }
      }, { redactResources });
    }
    const row = submitSetupProposal(opts.store, taskId, args, {
      type: "agent",
      name: actor.name,
      stageRunId: actor.kind === "run" ? actor.stageRunId : null,
      ...(actor.kind === "agent" ? { permissions: actor.permissionSet } : {}),
    }, secrets);
    return { setupProposal: presentSetupProposal(opts.store, row, { redactResources }) };
  }
  if (name === "list_setup_history" || name === "read_setup_history_session") {
    const taskId = taskIdOf(actor, args);
    assertSetupHistoryScenario(opts.store, actor, taskId);
    const secrets = opts.store.knownSecrets();
    if (name === "list_setup_history") return listSetupHistory(opts.store, opts.bridge, taskId, secrets);
    return readSetupHistorySession(opts.store, opts.bridge, taskId, args, secrets);
  }
  if (name === "get_dispatch_context") {
    if (actor.kind === "run") {
      taskIdOf(actor, args);
      assertDispatchRunActor(opts.store, actor);
      return dispatchContext(opts.store, dispatchConnectionStatus(opts.bridge));
    }
    if (args.taskId === undefined) {
      return dispatchContext(opts.store, dispatchConnectionStatus(opts.bridge));
    }
    const taskId = requiredText(args.taskId, "任务");
    requireTokenPermissions(actor, "tasks:read", "config:read");
    assertDispatchAdminActor(opts.store, taskId);
    return dispatchContext(opts.store, dispatchConnectionStatus(opts.bridge));
  }
  if (name === "dispatch_task") {
    const taskId = taskIdOf(actor, args);
    if (actor.kind === "run") assertDispatchRunActor(opts.store, actor);
    else assertDispatchAdminActor(opts.store, taskId);
    const result = await opts.engine.dispatchTask(taskId, workflowActor(actor), args, deliveryResponse);
    return { ...result, task: presentTask(result.task) };
  }
  if (actor.kind !== "agent") {
    throw httpError(403, "forbidden", "agent.tool_forbidden");
  }
  if (name === "get_inbox") return { items: buildInbox(opts.store, "en", { includeTranslations: false }) };
  if (name === "list_projects") {
    const includeArchived = parseIncludeArchivedFlag(args.includeArchived, false);
    return { projects: presentProjects(opts.store, opts.store.tasks.listProjects({ includeArchived })) };
  }
  if (name === "get_project_metrics") {
    return computeProjectInsights(opts.store, parseInsightsParams({
      days: args.days,
      projectId: args.projectId,
      includeArchived: args.includeArchived,
    }));
  }
  if (name === "list_task_types") return { taskTypes: opts.store.taskTypes.list().map(presentTaskType) };
  if (name === "create_task_type") return { taskType: presentTaskType(createTaskType(opts.store, args)) };
  if (name === "update_task_type") {
    return { taskType: presentTaskType(updateTaskType(opts.store, requiredText(args.taskTypeId, "任务类型"), args)) };
  }
  if (name === "list_roles") return { roles: opts.store.roles.listRoles().map(presentRole) };
  if (Object.hasOwn(PROMPT_TEMPLATE_TOOL_SCHEMAS, name)) return callPromptTemplateTool(opts.store, actor, name, args);
  if (name === "get_role") {
    const roleId = resolveRoleIdArg(args);
    const row = opts.store.roles.getRole(roleId);
    if (!row) throw httpError(404, "not_found", "role.not_found");
    return { role: presentRole(row), references: getRoleReferences(opts.store, roleId) };
  }
  if (name === "create_role") {
    return {
      role: createRole(opts.store, args, { actorType: "agent", actorName: actor.name, actorTokenId: actor.tokenId, entry: "mcp" }),
    };
  }
  if (name === "update_role") {
    const roleId = resolveRoleIdArg(args);
    return {
      role: updateRole(opts.store, roleId, args, { actorType: "agent", actorName: actor.name, actorTokenId: actor.tokenId, entry: "mcp" }),
    };
  }
  if (name === "delete_role") {
    const roleId = resolveRoleIdArg(args);
    return deleteRole(opts.store, roleId, { actorType: "agent", actorName: actor.name, actorTokenId: actor.tokenId, entry: "mcp" });
  }
  if (name === "create_project") return { project: presentProject(opts.store, createProject(opts.store, args)) };
  if (name === "update_project") {
    const projectKey = typeof args.id === "string" && args.id.trim() ? args.id : args.projectId;
    return { project: presentProject(opts.store, await updateProject(opts, requiredText(projectKey, "项目"), args)) };
  }
  if (name === "get_scheduling_settings") return presentSchedulingSettings(opts.store);
  if (name === "update_scheduling_settings") {
    saveSchedulingSettings(opts.store, args, new Date().toISOString(), {
      canReadTemplates: actor.permissionSet.has("config:read"),
      canReadTasks: actor.permissionSet.has("tasks:read"),
    });
    await opts.engine.noteSchedulingChanged();
    return presentSchedulingSettings(opts.store);
  }
  if (name === "get_timeout_settings") return readTimeoutPolicy(opts.store);
  if (name === "update_timeout_settings") return saveTimeoutPolicy(opts.store, args, new Date().toISOString());
  if (name === "get_dispatch_config") return readDispatchConfig(opts.store);
  if (name === "update_dispatch_config") return saveDispatchConfig(opts.store, args, new Date().toISOString());
  if (name === "create_setup_task") {
    if (actor.kind !== "agent") throw httpError(403, "forbidden", "agent.tool_forbidden");
    const language = args.language === undefined || args.language === null || args.language === "" ? "zh-CN" : args.language;
    if (language !== "zh-CN" && language !== "en") throw httpError(400, "bad_field", "agent.language_invalid");
    const outcome = await createOrReuseSetupTask(opts.store, opts.bridge, opts.engine, workflowActorFromAgent(actor), args, language);
    return { ...outcome, task: presentTask(outcome.task) };
  }
  if (name === "list_templates") return queryAgentTemplates(opts.store, args, "mcp");
  if (name === "create_template") {
    const created = createTemplate(opts.store, args, agentTemplateAudit(actor, "mcp", "mcp"), actor.permissionSet);
    return { template: presentTemplate(opts.store, created), promptCheck: checkTemplatePrompts(opts.store, created) };
  }
  if (name === "update_template") {
    if ("migrateTasks" in args && typeof args.migrateTasks !== "boolean") {
      throw httpError(400, "bad_field", "agent.migrate_tasks_boolean");
    }
    const willMigrate = args.migrateTasks !== false;
    if (willMigrate) {
      requireTokenPermissions(actor, "config:write", "workflow:write");
    }
    const templateId = requiredText(args.id ?? args.templateId, "模板");
    if (!willMigrate) {
      const updated = updateTemplate(opts.store, templateId, args, agentTemplateAudit(actor, "mcp", auditOriginOf(args, "mcp")), actor.permissionSet);
      return { template: presentTemplate(opts.store, updated), promptCheck: checkTemplatePrompts(opts.store, updated) };
    }
    const outcome = opts.store.transaction(() => {
      const updated = updateTemplate(opts.store, templateId, args, agentTemplateAudit(actor, "mcp", auditOriginOf(args, "mcp")), actor.permissionSet);
      const template = presentTemplate(opts.store, updated);
      const promptCheck = checkTemplatePrompts(opts.store, updated);
      const migration = migrateTemplateTasks(
        opts.store,
        template.id,
        { kind: "agent", name: actor.name, permissions: actor.permissionSet },
        "en",
        { includeTranslations: false, expectedTemplateVersion: template.version },
      );
      return { template, migration, promptCheck };
    });
    await drainTaskProjects(opts.engine, opts.store, outcome.migration.results.filter((item) => item.outcome === "migrated").map((item) => item.taskId));
    return outcome;
  }
  if (name === "delete_template") {
    const deleted = deleteTemplate(opts.store, templateDeleteId(args), {
      actorType: "agent",
      actorName: actor.name,
      actorTokenId: actor.tokenId,
      entry: "mcp",
    });
    return { ok: true, ...deleted };
  }
  if (name === "list_tasks") return queryAgentTasks(opts.store, actor, args, "mcp");
  if (name === "create_task") {
    const created = await createTaskAndMaybeStart(opts, actor, args, dispatchSource ? { dispatchSource } : undefined);
    const task = presentTask(created.task);
    if (!created.run && !created.startError) return { task, started: created.started };
    const redactor = readRedactor(opts.store);
    return {
      task,
      started: created.started,
      ...(created.run ? { run: presentStageRun(created.run, redactor), skippedStageIds: created.skippedStageIds, labelSync: created.labelSync && redactLabelSync(created.labelSync, redactor) } : {}),
      ...(created.startError ? { startError: redactor.text(created.startError) } : {}),
    };
  }
  if (name === "list_schedules") return queryAgentSchedules(opts.store, opts.bridge, args, "mcp");
  if (name === "get_model_switch_config") return { config: readModelSwitchConfig(opts.store) };
  if (name === "update_model_switch_config") {
    return {
      config: saveModelSwitchConfig(opts.store, versionArg(args.version), args, new Date().toISOString(), {
        actorType: "agent", actorName: actor.name, actorTokenId: actor.tokenId, entry: "mcp",
      }),
    };
  }
  if (name === "test_model_switch") return { decision: diagnoseModelSwitch(opts.store, args, opts.bridge.knownSecrets()) };
  if (name === "list_model_switch_events") {
    return {
      events: listModelSwitchEvents(opts.store, {
        outcome: optional(args.outcome) ?? "",
        taskId: optional(args.taskId) ?? "",
        limit: typeof args.limit === "number" ? args.limit : undefined,
      }),
    };
  }
  if (name === "preview_task_template_migration") {
    rejectRetiredResourceFields(args);
    return previewTaskTemplateMigration(opts.store, taskIdOf(actor, args), args.scope, "en", { includeTranslations: false });
  }
  if (name === "migrate_task_template") {
    rejectRetiredResourceFields(args);
    const result = migrateTaskTemplate(opts.store, taskIdOf(actor, args), args.planToken, { kind: "agent", name: actor.name, permissions: actor.permissionSet }, args.scope);
    await opts.engine.drainWaitingSlots(result.task.project_id);
    return { task: presentTask(result.task), stages: presentTaskStages(opts.store, result.stages, { redactResources: !actor.permissionSet.has("config:read") }) };
  }
  if (name === "update_task") return { task: presentTask(await updateTask(opts, actor, taskIdOf(actor, args), args)) };
  if (name === "close_task") return presentCloseTaskResult(await opts.engine.closeTask(taskIdOf(actor, args), { kind: "agent", name: actor.name, allowWorkflowAdmin: true }, args));
  if (name === "start_workflow") return { task: presentTask(await startTask(opts, workflowActorFromAgent(actor), taskIdOf(actor, args), args, { allowCustom: true, ...(dispatchSource ? { dispatchSource } : {}) })) };
  if (name === "attach_session") {
    const input = parseAttachSessionBody(args);
    const result = await opts.engine.attachExternalSession(
      taskIdOf(actor, args),
      workflowActorFromAgent(actor),
      input,
    );
    return presentAttachSession(result, readRedactor(opts.store));
  }
  if (name === "dispatch_from_session") {
    const result = await opts.engine.dispatchFromSession(actor, workflowActorFromAgent(actor), args, {
      sourceHeaders: sessionSourceHeaders,
      responseFinished: deliveryResponse,
    });
    const redactor = readRedactor(opts.store);
    return {
      ...result,
      task: presentTask(result.task),
      labelSync: redactLabelSync(result.labelSync, redactor),
    };
  }
  if (name === "patch_task_workflow") {
    const result = patchTaskForActor(opts.store, actor, taskIdOf(actor, args), args);
    await opts.engine.drainWaitingSlots(result.task.project_id);
    return { task: presentTask(result.task), stages: presentTaskStages(opts.store, result.stages, { redactResources: !actor.permissionSet.has("config:read") }) };
  }
  if (name === "approve_stage") {
    return { task: presentTask(await approveTaskStage(opts, actor, taskIdOf(actor, args), requiredText(args.stageId, "阶段"), args)) };
  }
  if (name === "reject_stage") {
    return { task: presentTask(await rejectTaskStage(opts, actor, taskIdOf(actor, args), requiredText(args.stageId, "阶段"), args)) };
  }
  if (name === "reset_reject_count") {
    return { task: presentTask(opts.engine.resetRejectCount(taskIdOf(actor, args), { kind: "agent", name: actor.name }, args.reason)) };
  }
  if (name === "link_tasks") {
    const row = await createLink(opts, actor, taskIdOf(actor, args), args);
    return { link: presentTaskLink(opts.store, row, row.source_task_id) };
  }
  if (name === "unlink_tasks") {
    await deleteLink(opts, taskIdOf(actor, args), requiredText(args.linkId, "linkId"));
    return { ok: true };
  }
  if (name === "list_connections") {
    return { connections: presentAgentConnections(opts.bridge, opts.store, parseConnectionListQuery(args, "mcp")) };
  }
  if (name === "ingest_external_event") {
    const plan = planInboundEventFromBody(opts.store, args);
    if (plan.autoStart) requireTokenPermissions(actor, "events:ingest", "workflow:write");
    const presented = presentExternalEventIngest(await ingestFromBody(opts.store, opts.engine, args));
    return actor.permissionSet.has("tasks:read") ? presented : { ...presented, task: null };
  }
  if (name === "list_external_events") {
    const status = optional(args.status);
    if (status && status !== "processed" && status !== "deduplicated" && status !== "ignored" && status !== "error") {
      throw httpError(400, "bad_status", "event.unknown_status");
    }
    const events = opts.store.events.listExternalEvents({
      sourceId: optional(args.sourceId),
      status,
      limit: typeof args.limit === "number" ? args.limit : 50,
    }).map(presentExternalEvent);
    return { events };
  }
  if (name === "list_task_events") {
    const types = typeof args.types === "string" ? args.types.split(",").map((item) => item.trim()).filter(Boolean) : undefined;
    return opts.store.workflow.listTaskEvents({
      taskId: typeof args.taskId === "string" && args.taskId.trim() ? args.taskId.trim() : undefined,
      types,
      afterSeq: typeof args.afterSeq === "number" && Number.isInteger(args.afterSeq) && args.afterSeq >= 0 ? args.afterSeq : 0,
      limit: typeof args.limit === "number" && Number.isInteger(args.limit) ? Math.min(200, Math.max(1, args.limit)) : 50,
    });
  }
  if (name === "cancel_stage_wait") {
    const expected = args.expectedRunId;
    return opts.engine.cancelStageWait(requiredText(args.taskId, "任务"), workflowActor(actor), typeof expected === "string" || expected === null ? expected : undefined);
  }
  throw httpError(403, "forbidden", "agent.tool_forbidden");
}

function workflowActor(actor: FolioActor) {
  return workflowActorFromAgent(actor);
}

function taskIdOf(actor: FolioActor, args: Record<string, unknown>): string {
  const requested = args.taskId;
  if (actor.kind === "run") {
    if (requested === undefined || requested === null || requested === "") return actor.taskId;
    if (typeof requested !== "string" || requested.trim() !== actor.taskId) {
      throw httpError(403, "forbidden", "agent.stage_token_access_own_task");
    }
    return actor.taskId;
  }
  return requiredText(requested, "任务");
}

function templateDeleteId(args: Record<string, unknown>): string {
  if (args.id !== undefined && args.id !== null && typeof args.id !== "string") {
    throw httpError(400, "bad_field", "field.wrong_type", { label: "id" });
  }
  if (args.templateId !== undefined && args.templateId !== null && typeof args.templateId !== "string") {
    throw httpError(400, "bad_field", "field.wrong_type", { label: "templateId" });
  }
  const id = typeof args.id === "string" ? args.id.trim() : "";
  const templateId = typeof args.templateId === "string" ? args.templateId.trim() : "";
  if (id && templateId && id !== templateId) throw httpError(400, "bad_field", "agent.template_id_mismatch");
  const chosen = id || templateId;
  if (!chosen) throw httpError(400, "bad_field", "field.required", { label: "模板" });
  return chosen;
}

function versionArg(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw httpError(400, "bad_field", "agent.config_version_invalid");
  }
  return value;
}

function optional(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}
