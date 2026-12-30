import { rm } from "node:fs/promises";
import type { Context, Hono } from "hono";
import { matchedRoutes } from "hono/route";
import type { TaskStatus } from "@shared/vocab.js";
import { summarizeTaskCost } from "../../domain/task-cost.js";
import { summarizeTaskHierarchy } from "../../domain/task-links.js";
import type { FolioActor, FolioVariables } from "../../actors.js";
import {
  approveTaskStage,
  createLink,
  createProject,
  createTaskAndMaybeStart,
  createTemplate,
  deleteLink,
  deleteProject,
  deleteTemplate,
  rejectTaskStage,
  seedTemplates,
  patchTaskForActor,
  updateLink,
  updateProject,
  updateTemplate,
  type AdminOptions,
} from "./admin.js";
import { deleteTask, startTask, updateTask } from "../../domain/tasks/service.js";
import { reconcileInboxNotificationTasks } from "../../domain/inbox-reconcile.js";
import { mountAgentMcp } from "./mcp.js";
import { extractDispatchSourceHeaders } from "../../domain/dispatch-env.js";
import { extractStageContextHeaders } from "./stage-attribution.js";
import { parseConnectionListQuery, presentAgentConnections } from "./connections.js";
import { queryAgentSchedules, queryAgentTasks, queryAgentTemplates } from "./list-projection.js";
import { mountAgentAttachRoutes } from "./attach-routes.js";
import { mountAgentCommentReadRoutes } from "./comment-read-routes.js";
import { mountAgentDispatchRoutes } from "./dispatch-routes.js";
import { mountAgentTimeoutRoutes } from "./timeout-routes.js";
import { mountAgentInsightsRoutes, parseAgentProjectsIncludeArchived } from "./insights.js";
import { mountAgentReviewBriefRoutes, presentAgentTaskDetailExtensions } from "./review-brief-routes.js";
import { mountAgentRoleRoutes } from "./roles-routes.js";
import { mountAgentPromptTemplateRoutes } from "./prompt-templates-routes.js";
import { mountAgentSessionWatchRoutes } from "./session-watch-routes.js";
import { mountModelSwitchRoutes } from "../shared/model-switch.js";
import { presentSchedulingSettings, saveSchedulingSettings } from "../../scheduling-settings.js";
import { declareFromAgent, eventStreamResponse, listEvents, readEventFilter, readEventStreamFilter, workflowActorFromAgent } from "../../task-event-http.js";
import { responseFinished } from "../../response-finished.js";
import { assertStageRunCurrent } from "../../domain/stage-run-guard.js";
import { privateBriefAttachmentIds } from "../../domain/review-brief-attachments.js";
import { listTemplateAudits, templateAuditLimit } from "../../admin-audit.js";
import { agentTemplateAudit, auditOriginOf } from "../../template-change.js";
import { checkTemplatePrompts } from "../../domain/templates/prompt-check.js";
import {
  addEvidenceForActor,
  addTaskComment,
  updateCommentStatusForActor,
  deliverForActor,
  linkedTaskContext,
  readStageRuns,
  readTaskContext,
} from "./ops.js";
import { requireLinkedTaskAccess, requireTaskAccess } from "./task-access.js";
import { addArtifactForActor } from "./artifact-writes.js";
import { hashToken, newId } from "../../crypto.js";
import type { FolioStore } from "../../store/index.js";
import { HttpError, httpError } from "../../errors.js";
import { AGENT_LANGUAGE } from "../../i18n.js";
import { text } from "../../http/validate.js";
import { redactWebhookRunWrite } from "../../domain/webhook-run-write.js";
import { explainedToHttpError, readExplained } from "../../paseo/explain.js";
import { readJsonObject } from "../../http-body.js";
import { mountEventRoutes, type EventApiOptions } from "../shared/events.js";
import { buildInbox } from "../../domain/inbox.js";
import { rejectRetiredResourceFields } from "../../domain/resource-pools/settings.js";
import { buildChecklist, listEvidence } from "../../domain/acceptance.js";
import { assertTaskNotClosed } from "../../domain/task-closure.js";
import { migrateTaskTemplate, previewTaskTemplateMigration } from "../../domain/template-migration.js";
import { presentSetupProposal, setupContext, submitSetupProposal } from "../../domain/setup-proposal.js";
import { listSetupHistory, readSetupHistorySession } from "../../domain/setup-history.js";
import { createOrReuseSetupTask } from "../../domain/setup-task.js";
import {
  isPublicActivity, presentActivity, presentArtifact, presentAssociation, presentAttachment, presentCloseTaskResult,
  presentComment, presentDispatch, presentProject, presentProjects, presentRunTaskContentUpdate,
  presentStageRun, presentTask, presentTaskLink, presentTaskStage, presentTaskStages,
  presentTaskType, presentTemplate,
} from "../present.js";
import { createTaskType, updateTaskType } from "../../task-types.js";
import { MAX_JSON_BYTES, SUGGESTED_DAEMON_URL } from "@shared/dto/common.js";
import {
  assertAgentRouteAuthorized,
  assertEventSourceMutationPermissions,
  assertSetupHistoryScenario,
  authenticateClientToken,
  presentSelfToken,
  requireClientActor,
  requireTokenPermissions,
} from "./permissions.js";
import { planInboundEventFromBody } from "../../domain/events.js";
import { parseStreamingUpload } from "../../storage/multipart.js";
import { persistTaskAttachment, sendTaskAttachment, uploadFailure } from "../../storage/task-attachments.js";
import { readRedactor, redactAcceptanceChecklist, redactEvidenceList, redactLabelSync } from "../../read-redact.js";

type AgentApiOptions = AdminOptions & EventApiOptions;

export function mountAgentApi<E extends { Variables: FolioVariables }>(app: Hono<E>, opts: AgentApiOptions): void {
  app.use("/api/agent/v1/*", async (c, next) => {
    if (c.req.method === "GET" && c.req.path === "/api/agent/v1/mcp") {
      c.header("Allow", "POST");
      return c.body(null, 405);
    }
    const header = c.req.header("authorization") ?? "";
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (!match?.[1]) throw httpError(401, "agent_auth", "agent.auth_required");
    const raw = match[1].trim();
    const endpoint = matchedRoutes(c).find((route) => route.path.startsWith("/api/agent/") && !(route.method === "ALL" && route.path === "/api/agent/v1/*"));
    const endpointMethod = endpoint?.method === "ALL" ? c.req.method : (endpoint?.method ?? c.req.method);
    if (raw.startsWith("folio_run_")) {
      const run = opts.store.auth.findRunTokenByHash(hashToken(raw));
      if (!run) throw httpError(401, "agent_auth", "agent.token_invalid");
      assertStageRunCurrent(opts.store, run.task_id, run.stage_run_id, run.id);
      const actor: FolioActor = { kind: "run", taskId: run.task_id, stageRunId: run.stage_run_id, tokenId: run.id, name: run.actor_name };
      if (endpoint) assertAgentRouteAuthorized(actor, endpointMethod, endpoint.path);
      c.set("folioActor", actor);
      await next();
      return;
    }
    const actor = authenticateClientToken(opts.store, raw);
    if (endpoint) assertAgentRouteAuthorized(actor, endpointMethod, endpoint.path);
    c.set("folioActor", actor);
    await next();
  });

  app.get("/api/agent/v1/token", (c) => {
    const actor = requireClientActor(actorOf(c));
    c.header("Cache-Control", "no-store");
    const invGen = opts.store.sessionWatches.handoffs.getTokenInvalidationGen(actor.tokenId);
    return c.json(presentSelfToken(actor, invGen));
  });

  app.get("/api/agent/v1/tasks", (c) => {
    return c.json(queryAgentTasks(opts.store, actorOf(c), c.req.query(), "rest"));
  });

  app.get("/api/agent/v1/tasks/:id/context", (c) => {
    return c.json(readTaskContext(opts.store, actorOf(c), c.req.param("id"), {
      mode: c.req.query("mode"),
      runId: c.req.query("runId"),
      includeOmitted: c.req.query("includeOmitted"),
    }));
  });

  app.get("/api/agent/v1/tasks/:id/setup-proposal/context", (c) => {
    const actor = actorOf(c);
    const taskId = c.req.param("id");
    assertSetupProposalActor(opts.store, actor, taskId);
    const redactResources = !(actor.kind === "agent" && actor.permissionSet.has("config:read"));
    return c.json(setupContext(opts.store, taskId, (connectionId) => {
      try {
        return opts.bridge.viewOne(connectionId).connection;
      } catch {
        return "unknown";
      }
    }, { redactResources }));
  });

  app.post("/api/agent/v1/tasks/:id/setup-proposal", async (c) => {
    const actor = actorOf(c);
    const taskId = c.req.param("id");
    assertSetupProposalActor(opts.store, actor, taskId);
    const body = await readJson(c);
    const row = submitSetupProposal(opts.store, taskId, body, {
      type: "agent",
      name: actor.name,
      stageRunId: actor.kind === "run" ? actor.stageRunId : null,
      ...(actor.kind === "agent" ? { permissions: actor.permissionSet } : {}),
    }, opts.store.knownSecrets());
    const redactResources = !(actor.kind === "agent" && actor.permissionSet.has("config:read"));
    return c.json({ setupProposal: presentSetupProposal(opts.store, row, { redactResources }) }, 201);
  });

  app.post("/api/agent/v1/setup-task", async (c) => {
    const actor = requireClientActor(actorOf(c));
    const body = await readLoose(c);
    const language = body.language === undefined || body.language === null || body.language === "" ? "zh-CN" : body.language;
    if (language !== "zh-CN" && language !== "en") throw httpError(400, "bad_field", "agent.language_invalid");
    const outcome = await createOrReuseSetupTask(opts.store, opts.bridge, opts.engine, workflowActorFromAgent(actor), body, language);
    return c.json({ ...outcome, task: presentTask(outcome.task) }, outcome.created ? 201 : 200);
  });

  app.post("/api/agent/v1/tasks/:id/setup-proposal/history/sessions", async (c) => {
    const actor = actorOf(c);
    const taskId = c.req.param("id");
    assertSetupHistoryScenario(opts.store, actor, taskId);
    return c.json(await listSetupHistory(opts.store, opts.bridge, taskId, opts.store.knownSecrets()));
  });

  app.post("/api/agent/v1/tasks/:id/setup-proposal/history/session", async (c) => {
    const actor = actorOf(c);
    const taskId = c.req.param("id");
    assertSetupHistoryScenario(opts.store, actor, taskId);
    const body = await readJson(c);
    return c.json(await readSetupHistorySession(opts.store, opts.bridge, taskId, body, opts.store.knownSecrets()));
  });

  app.get("/api/agent/v1/tasks/:id/evidences", (c) => {
    const task = requireTaskAccess(opts.store, c.req.param("id"), actorOf(c));
    return c.json({ evidences: redactEvidenceList(listEvidence(opts.store, task.id), readRedactor(opts.store)) });
  });

  app.post("/api/agent/v1/tasks/:id/evidences", async (c) => {
    const body = await readJson(c);
    const contextHeaders = extractStageContextHeaders((name) => c.req.header(name));
    return c.json(addEvidenceForActor(opts.store, actorOf(c), c.req.param("id"), body, contextHeaders), 201);
  });

  mountAgentCommentReadRoutes(app, opts.store);

  app.get("/api/agent/v1/tasks/:id/runs/:runId", (c) => {
    const actor = actorOf(c);
    return c.json(readStageRuns(opts.store, actor, c.req.param("id"), { runId: c.req.param("runId") }));
  });

  app.get("/api/agent/v1/tasks/:id/runs", (c) => {
    const actor = actorOf(c);
    return c.json(readStageRuns(opts.store, actor, c.req.param("id"), {
      limit: c.req.query("limit"),
      beforeId: c.req.query("beforeId"),
      full: c.req.query("full"),
    }));
  });

  app.get("/api/agent/v1/tasks/:id/linked/:linkedTaskId", (c) => {
    const actor = actorOf(c);
    return c.json(linkedTaskContext(opts.store, actor, c.req.param("id"), c.req.param("linkedTaskId"), c.req.query("mode")));
  });

  app.get("/api/agent/v1/tasks/:id/linked/:linkedTaskId/attachments/:attId", async (c) => {
    const task = requireLinkedTaskAccess(opts.store, actorOf(c), c.req.param("id"), c.req.param("linkedTaskId"));
    const attachmentId = c.req.param("attId");
    if (privateBriefAttachmentIds(opts.store, task.id)?.has(attachmentId)) throw httpError(404, "not_found", "attachment.not_found");
    return sendTaskAttachment(c, opts, task.id, attachmentId);
  });

  app.get("/api/agent/v1/tasks/:id", (c) => {
    const actor = actorOf(c);
    const task = requireTaskAccess(opts.store, c.req.param("id"), actor);
    return c.json(taskDetail(opts, task.id, actor));
  });

  app.post("/api/agent/v1/tasks/:id/comments", async (c) => {
    const actor = actorOf(c);
    const body = await readJson(c);
    recheckRun(opts.store, actor);
    const contextHeaders = extractStageContextHeaders((name) => c.req.header(name));
    const redactor = readRedactor(opts.store);
    const result = addTaskComment(opts.store, actor, c.req.param("id"), body, redactor.secrets, contextHeaders);
    return c.json({ comment: presentComment(result.comment, redactor) }, result.replay ? 200 : 201);
  });

  app.patch("/api/agent/v1/tasks/:id/comments/:commentId", async (c) => {
    const actor = actorOf(c);
    const body = await readJson(c);
    recheckRun(opts.store, actor);
    const row = updateCommentStatusForActor(opts.store, actor, c.req.param("id"), c.req.param("commentId"), body);
    return c.json({ comment: presentComment(row, readRedactor(opts.store)) });
  });

  app.delete("/api/agent/v1/tasks/:id/comments/:commentId", (c) => {
    const actor = actorOf(c);
    if (actor.kind === "agent") throw httpError(403, "forbidden", "comment.field_forbidden");
    recheckRun(opts.store, actor);
    requireTaskAccess(opts.store, c.req.param("id"), actor);
    throw httpError(403, "forbidden", "comment.field_forbidden");
  });

  app.post("/api/agent/v1/tasks/:id/attachments", async (c) => {
    const actor = actorOf(c);
    const task = requireTaskAccess(opts.store, c.req.param("id"), actor);
    if (actor.kind !== "run") assertTaskNotClosed(task);
    let parsed;
    try {
      parsed = await parseStreamingUpload(c.req.raw);
    } catch (error) {
      throw uploadFailure(error);
    }
    try {
      if (parsed.size === 0) throw httpError(400, "bad_file", "attachment.empty_file");
      const run = actor.kind === "run" ? opts.store.runs.getStageRun(actor.stageRunId) : null;
      const row = await persistTaskAttachment(opts, {
        taskId: task.id,
        stageRunId: actor.kind === "run" ? actor.stageRunId : null,
        uploadedByType: "agent",
        uploadedByName: actor.name,
        filename: redactWebhookRunWrite(opts.store, run, parsed.filename),
        mime: parsed.mime,
        filePath: parsed.filePath,
        size: parsed.size,
        sha256: parsed.sha256,
        tokenId: actor.kind === "run" ? actor.tokenId : null,
        clientTokenId: actor.kind === "agent" ? actor.tokenId : null,
      });
      return c.json({ attachment: presentAttachment(row) }, 201);
    } finally {
      await rm(parsed.dir, { recursive: true, force: true });
    }
  });

  app.get("/api/agent/v1/tasks/:id/attachments/:attId", async (c) => {
    const actor = actorOf(c);
    requireTaskAccess(opts.store, c.req.param("id"), actor);
    return sendTaskAttachment(c, opts, c.req.param("id"), c.req.param("attId"));
  });

  app.post("/api/agent/v1/tasks/:id/deliver", async (c) => {
    const actor = actorOf(c);
    const body = await readJson(c);
    recheckRun(opts.store, actor);
    const secrets = opts.store.knownSecrets();
    const task = await deliverForActor(opts.store, opts.engine, actor, c.req.param("id"), body, responseFinished(c.env), secrets);
    return c.json({ task: presentTask(task) });
  });

  app.get("/api/agent/v1/task-events", (c) => {
    return c.json(listEvents(opts.store, readEventFilter(c)));
  });

  app.get("/api/agent/v1/task-events/stream", (c) => {
    const actor = requireClientActor(actorOf(c));
    return eventStreamResponse(opts.store, readEventStreamFilter(c), c.req.raw.signal, { tokenId: actor.tokenId, expiresAt: actor.expiresAt });
  });

  app.post("/api/agent/v1/tasks/:id/stage-wait", async (c) => {
    const actor = actorOf(c);
    recheckRun(opts.store, actor);
    return c.json(await declareFromAgent(opts.engine, actor, c.req.param("id"), await readJson(c)));
  });

  app.post("/api/agent/v1/tasks/:id/stage-wait/cancel", async (c) => {
    const actor = requireClientActor(actorOf(c));
    const body = await readJson(c);
    const expected = body.expectedRunId;
    return c.json(await opts.engine.cancelStageWait(
      c.req.param("id"),
      workflowActorFromAgent(actor),
      typeof expected === "string" || expected === null ? expected : undefined,
    ));
  });

  app.post("/api/agent/v1/tasks/:id/child-tasks", async (c) => {
    const actor = actorOf(c);
    recheckRun(opts.store, actor);
    if (actor.kind === "run" && actor.taskId !== c.req.param("id")) {
      throw httpError(403, "forbidden", "agent.stage_token_access_own_task");
    }
    return c.json(await opts.engine.spawnChildTasks(c.req.param("id"), workflowActorFromAgent(actor), await readJson(c)), 201);
  });

  app.post("/api/agent/v1/tasks/:id/reject", async (c) => {
    const actor = actorOf(c);
    if (actor.kind !== "run") throw httpError(403, "forbidden", "agent.auto_send_back_run_only");
    if (actor.taskId !== c.req.param("id")) throw httpError(403, "forbidden", "agent.stage_token_access_own_task");
    const body = await readJson(c);
    await opts.engine.rejectByRunToken(actor, { reason: body.reason, nextAction: body.nextAction, targetStageId: body.targetStageId });
    const task = opts.store.tasks.getTask(actor.taskId);
    if (!task) throw httpError(404, "not_found", "task.not_found");
    return c.json({ task: presentTask(task) });
  });

  app.post("/api/agent/v1/tasks/:id/progress", async (c) => {
    const actor = actorOf(c);
    const body = await readLoose(c);
    recheckRun(opts.store, actor);
    if ("status" in body || body.done === true) throw httpError(403, "human_accept_required", "agent.status_forbidden");
    const taskId = c.req.param("id");
    const input = redactLegacyInput(opts.store, actor, taskId, {
      ...(typeof body.note === "string" ? { note: body.note } : {}),
      ...(typeof body.nextAction === "string" ? { nextAction: body.nextAction } : {}),
    });
    const noteValue = typeof body.note === "string" ? input.note : body.note;
    const nextActionValue = typeof body.nextAction === "string" ? input.nextAction : body.nextAction;
    const note = text(noteValue, "进度", 1, 4000);
    const now = new Date().toISOString();
    opts.store.transaction(() => {
      const task = requireTaskAccess(opts.store, taskId, actor);
      assertTaskNotClosed(task);
      if (task.status === "done") throw httpError(409, "already_done", "agent.task_done_readonly");
      const nextStatus: TaskStatus = task.status === "backlog" ? "in_progress" : task.status;
      opts.store.tasks.updateTask(task.id, {
        status: nextStatus,
        ...(body.nextAction === undefined ? {} : { next_action: text(nextActionValue, "下一步", 0, 500) }),
        updated_at: now,
      });
      record(opts.store, task.id, actor, "progress", note);
    });
    c.header("Deprecation", "true");
    c.header("Warning", '299 - "Deprecated: POST /api/agent/v1/tasks/:id/progress is deprecated; use POST /api/agent/v1/tasks/:id/comments and PATCH /api/agent/v1/tasks/:id instead"');
    return c.json({ task: presentTask(opts.store.tasks.getTask(taskId)!) });
  });

  app.post("/api/agent/v1/tasks/:id/artifacts", async (c) => {
    const actor = actorOf(c);
    const taskId = c.req.param("id");
    requireTaskAccess(opts.store, taskId, actor);
    const body = await readLoose(c);
    recheckRun(opts.store, actor);
    const row = addArtifactForActor(opts.store, actor, taskId, body, { recordActivity: true });
    return c.json({ artifact: presentArtifact(row) }, 201);
  });

  app.post("/api/agent/v1/tasks/:id/submit", async (c) => {
    const actor = actorOf(c);
    const body = await readLoose(c);
    recheckRun(opts.store, actor);
    const taskId = c.req.param("id");
    const input = redactLegacyInput(opts.store, actor, taskId, typeof body.note === "string" ? { note: body.note } : {});
    const noteValue = typeof body.note === "string" ? input.note : body.note;
    const note = text(noteValue ?? "提交验收。", "说明", 0, 2000);
    const now = new Date().toISOString();
    opts.store.transaction(() => {
      const task = requireTaskAccess(opts.store, taskId, actor);
      assertTaskNotClosed(task);
      if (task.status === "done") throw httpError(409, "already_done", "agent.task_done_submit");
      if (opts.store.workflow.taskHasStages(task.id)) {
        throw httpError(409, "workflow_managed", "agent.legacy_submit_workflow");
      }
      opts.store.tasks.updateTask(task.id, { status: "awaiting_review", updated_at: now });
      record(opts.store, task.id, actor, "submitted", note || "提交验收。等待人决定，不是完成。");
      reconcileInboxNotificationTasks(opts.store, [task.id], { now });
    });
    c.header("Deprecation", "true");
    c.header("Warning", '299 - "Deprecated: POST /api/agent/v1/tasks/:id/submit is deprecated; use PATCH /api/agent/v1/tasks/:id or POST /api/agent/v1/tasks/:id/deliver for workflow stages instead"');
    return c.json({ task: presentTask(opts.store.tasks.getTask(taskId)!) });
  });

  mountAgentReviewBriefRoutes(app, opts);

  app.post("/api/agent/v1/tasks/:id/done", (c) => {
    actorOf(c);
    throw httpError(403, "human_accept_required", "agent.no_done_route");
  });

  app.get("/api/agent/v1/inbox", (c) => {
    return c.json({ items: buildInbox(opts.store, "en", { includeTranslations: false }) });
  });

  app.get("/api/agent/v1/projects", (c) => {
    return c.json({ projects: presentProjects(opts.store, opts.store.tasks.listProjects({ includeArchived: parseAgentProjectsIncludeArchived(c.req.query("includeArchived")) })) });
  });

  app.get("/api/agent/v1/task-types", (c) => {
    actorOf(c);
    return c.json({ taskTypes: opts.store.taskTypes.list().map(presentTaskType) });
  });

  app.post("/api/agent/v1/task-types", async (c) => {
    return c.json({ taskType: presentTaskType(createTaskType(opts.store, await readJson(c))) }, 201);
  });

  app.patch("/api/agent/v1/task-types/:id", async (c) => {
    return c.json({ taskType: presentTaskType(updateTaskType(opts.store, c.req.param("id"), await readJson(c))) });
  });

  app.post("/api/agent/v1/projects", async (c) => {
    const body = await readJson(c);
    return c.json({ project: presentProject(opts.store, createProject(opts.store, body)) }, 201);
  });

  app.patch("/api/agent/v1/projects/:id", async (c) => {
    const body = await readJson(c);
    return c.json({ project: presentProject(opts.store, await updateProject(opts, c.req.param("id"), body)) });
  });

  app.delete("/api/agent/v1/projects/:id", async (c) => {
    await deleteProject(opts, c.req.param("id"));
    return c.json({ ok: true });
  });

  app.get("/api/agent/v1/settings/scheduling", (c) => {
    return c.json(presentSchedulingSettings(opts.store));
  });

  app.patch("/api/agent/v1/settings/scheduling", async (c) => {
    const actor = requireClientActor(actorOf(c));
    saveSchedulingSettings(opts.store, await readJson(c), new Date().toISOString(), {
      canReadTemplates: actor.permissionSet.has("config:read"),
      canReadTasks: actor.permissionSet.has("tasks:read"),
    });
    await opts.engine.noteSchedulingChanged();
    return c.json(presentSchedulingSettings(opts.store));
  });

  app.get("/api/agent/v1/templates", (c) => {
    return c.json(queryAgentTemplates(opts.store, c.req.query(), "rest"));
  });

  app.post("/api/agent/v1/templates/seed-defaults", (c) => {
    const seeded = seedTemplates(opts.store);
    return c.json({ template: presentTemplate(opts.store, seeded.row), created: seeded.created }, seeded.created ? 201 : 200);
  });

  app.post("/api/agent/v1/templates", async (c) => {
    const actor = requireClientActor(actorOf(c));
    const body = await readJson(c);
    const created = createTemplate(opts.store, body, agentTemplateAudit(actor, "admin_rest", "admin_rest"), actor.permissionSet);
    return c.json({ template: presentTemplate(opts.store, created), promptCheck: checkTemplatePrompts(opts.store, created) }, 201);
  });

  app.get("/api/agent/v1/templates/:id", (c) => {
    const row = opts.store.templates.getWorkflowTemplate(c.req.param("id"));
    if (!row) throw httpError(404, "not_found", "template.not_found");
    return c.json({ template: presentTemplate(opts.store, row) });
  });

  app.get("/api/agent/v1/templates/:id/references", (c) => {
    const preview = opts.store.templates.previewWorkflowTemplateReferences(c.req.param("id"));
    if (!preview) throw httpError(404, "not_found", "template.not_found");
    return c.json(preview);
  });

  app.patch("/api/agent/v1/templates/:id", async (c) => {
    const actor = requireClientActor(actorOf(c));
    const body = await readJson(c);
    const updated = updateTemplate(opts.store, c.req.param("id"), body, agentTemplateAudit(actor, "admin_rest", auditOriginOf(body, "admin_rest")), actor.permissionSet);
    return c.json({ template: presentTemplate(opts.store, updated), promptCheck: checkTemplatePrompts(opts.store, updated) });
  });

  app.get("/api/agent/v1/templates/:id/audits", (c) => {
    const id = c.req.param("id");
    if (!opts.store.templates.getWorkflowTemplate(id)) throw httpError(404, "not_found", "template.not_found");
    return c.json({ audits: listTemplateAudits(opts.store.audit, id, templateAuditLimit(c.req.query("limit"))) });
  });

  app.delete("/api/agent/v1/templates/:id", (c) => {
    const actor = requireClientActor(actorOf(c));
    const deleted = deleteTemplate(opts.store, c.req.param("id"), {
      actorType: "agent",
      actorName: actor.name,
      actorTokenId: actor.tokenId,
      entry: "admin_rest",
    });
    return c.json({ ok: true, ...deleted });
  });

  app.post("/api/agent/v1/tasks", async (c) => {
    const actor = requireClientActor(actorOf(c));
    const body = await readJson(c);
    const created = await createTaskAndMaybeStart(opts, actor, body, {
      dispatchSource: extractDispatchSourceHeaders((name) => c.req.header(name)),
      allowCreationWatchIntent: true,
    });
    const task = presentTask(created.task);
    if (!created.run && !created.startError) {
      return c.json({ task, started: created.started, ...(created.creationWatch ? { creationWatch: created.creationWatch } : {}) }, 201);
    }
    const redactor = readRedactor(opts.store);
    return c.json({
      task,
      started: created.started,
      ...(created.run ? { run: presentStageRun(created.run, redactor), skippedStageIds: created.skippedStageIds, labelSync: created.labelSync && redactLabelSync(created.labelSync, redactor) } : {}),
      ...(created.startError ? { startError: redactor.text(created.startError) } : {}),
      ...(created.creationWatch ? { creationWatch: created.creationWatch } : {}),
    }, 201);
  });

  app.patch("/api/agent/v1/tasks/:id", async (c) => {
    const body = await readJson(c);
    const actor = actorOf(c);
    if (actor.kind === "run") {
      if (c.req.param("id") !== actor.taskId) throw httpError(403, "forbidden", "agent.stage_token_access_own_task");
      return c.json(presentRunTaskContentUpdate(await opts.engine.updateTaskContentByRun(actor, body)));
    }
    return c.json({ task: presentTask(await updateTask(opts, actor, c.req.param("id"), body)) });
  });

  app.delete("/api/agent/v1/tasks/:id", async (c) => {
    await deleteTask(opts, c.req.param("id"));
    return c.json({ ok: true });
  });

  app.post("/api/agent/v1/tasks/:id/start", async (c) => {
    const actor = requireClientActor(actorOf(c));
    const body = await readJsonObject(c.req.raw, MAX_JSON_BYTES, undefined, true);
    return c.json({ task: presentTask(await startTask(opts, workflowActorFromAgent(actor), c.req.param("id"), body, { allowCustom: true, dispatchSource: extractDispatchSourceHeaders((name) => c.req.header(name)) })) });
  });

  app.post("/api/agent/v1/tasks/:id/workflow/patch", async (c) => {
    const actor = actorOf(c);
    const result = patchTaskForActor(opts.store, actor, c.req.param("id"), await readJson(c));
    await opts.engine.drainWaitingSlots(result.task.project_id);
    const redactResources = !(actor.kind === "agent" && actor.permissionSet.has("config:read"));
    return c.json({ task: presentTask(result.task), stages: presentTaskStages(opts.store, result.stages, { redactResources }) });
  });

  app.post("/api/agent/v1/tasks/:id/close", async (c) => {
    const actor = requireClientActor(actorOf(c));
    return c.json(presentCloseTaskResult(await opts.engine.closeTask(c.req.param("id"), { kind: "agent", name: actor.name, allowWorkflowAdmin: true }, await readJson(c))));
  });

  app.get("/api/agent/v1/tasks/:id/template-migration/preview", (c) => {
    return c.json(previewTaskTemplateMigration(opts.store, c.req.param("id"), c.req.query("scope"), "en", { includeTranslations: false }));
  });

  app.post("/api/agent/v1/tasks/:id/template-migration", async (c) => {
    const actor = requireClientActor(actorOf(c));
    const body = await readJson(c);
    rejectRetiredResourceFields(body);
    const result = migrateTaskTemplate(opts.store, c.req.param("id"), body.planToken, { kind: "agent", name: actor.name, permissions: actor.permissionSet }, body.scope);
    await opts.engine.drainWaitingSlots(result.task.project_id);
    return c.json({ task: presentTask(result.task), stages: presentTaskStages(opts.store, result.stages, { redactResources: !actor.permissionSet.has("config:read") }) });
  });

  app.post("/api/agent/v1/tasks/:id/stages/:stageId/approve", async (c) => {
    const actor = requireClientActor(actorOf(c));
    const body = await readJson(c);
    return c.json({ task: presentTask(await approveTaskStage(opts, actor, c.req.param("id"), c.req.param("stageId"), body)) });
  });

  app.post("/api/agent/v1/tasks/:id/stages/:stageId/reject", async (c) => {
    const actor = requireClientActor(actorOf(c));
    const body = await readJson(c);
    return c.json({ task: presentTask(await rejectTaskStage(opts, actor, c.req.param("id"), c.req.param("stageId"), body)) });
  });

  app.post("/api/agent/v1/tasks/:id/reject-count/reset", async (c) => {
    const actor = requireClientActor(actorOf(c));
    const body = await readJson(c);
    return c.json({ task: presentTask(opts.engine.resetRejectCount(c.req.param("id"), { kind: "agent", name: actor.name }, body.reason)) });
  });

  app.post("/api/agent/v1/tasks/:id/links", async (c) => {
    const actor = requireClientActor(actorOf(c));
    const body = await readJson(c);
    const row = await createLink(opts, actor, c.req.param("id"), body);
    return c.json({ link: presentTaskLink(opts.store, row, c.req.param("id")) }, 201);
  });

  app.patch("/api/agent/v1/tasks/:id/links/:linkId", async (c) => {
    const body = await readJson(c);
    const row = await updateLink(opts, c.req.param("id"), c.req.param("linkId"), body);
    return c.json({ link: presentTaskLink(opts.store, row, c.req.param("id")) });
  });

  app.delete("/api/agent/v1/tasks/:id/links/:linkId", async (c) => {
    await deleteLink(opts, c.req.param("id"), c.req.param("linkId"));
    return c.json({ ok: true });
  });

  app.get("/api/agent/v1/connections", (c) => {
    return c.json({ connections: presentAgentConnections(opts.bridge, opts.store, parseConnectionListQuery(c.req.query(), "rest")), suggestedUrl: SUGGESTED_DAEMON_URL });
  });

  app.get("/api/agent/v1/connections/:id/catalog", async (c) => {
    const id = c.req.param("id");
    const connection = opts.store.connections.getConnection(id);
    if (!connection) throw httpError(404, "not_found", "connection.not_found");
    if (connection.driver_type !== "paseo") throw httpError(400, "unsupported_driver_capability", "connection.unsupported_driver_capability");
    try {
      return c.json(await opts.bridge.listCatalog(id));
    } catch (error) {
      const explained = readExplained(error);
      if (explained) throw explainedToHttpError(502, explained);
      throw httpError(502, "paseo_unavailable", "paseo.directory_unavailable");
    }
  });

  app.get("/api/agent/v1/schedules", async (c) => {
    return c.json(await queryAgentSchedules(opts.store, opts.bridge, c.req.query(), "rest"));
  });

  mountEventRoutes(app, "/api/agent/v1", opts, (c) => {
    requireClientActor(actorOf(c));
  }, false, {
    beforeSourceMutate: (c, body, mergedRow) => assertEventSourceMutationPermissions(actorOf(c), body, mergedRow),
    beforeIngest: (c, body) => {
      const actor = requireClientActor(actorOf(c));
      const plan = planInboundEventFromBody(opts.store, body);
      if (plan.autoStart) requireTokenPermissions(actor, "events:ingest", "workflow:write");
      return { redactTask: !actor.permissionSet.has("tasks:read") };
    },
    dryRunLanguage: () => ({ language: AGENT_LANGUAGE.language, includeTranslations: false }),
  });
  mountModelSwitchRoutes(app, "/api/agent/v1/model-switch", { store: opts.store, secrets: () => opts.bridge.knownSecrets() }, (c) => {
    const actor = requireClientActor(actorOf(c));
    return { actorType: "agent", actorName: actor.name, actorTokenId: actor.tokenId, entry: "admin_rest" };
  });
  mountAgentAttachRoutes(app, opts);
  mountAgentDispatchRoutes(app, opts);
  mountAgentTimeoutRoutes(app, opts);
  mountAgentInsightsRoutes(app, opts);
  mountAgentRoleRoutes(app, opts);
  mountAgentPromptTemplateRoutes(app, opts);
  mountAgentSessionWatchRoutes(app, opts);
  mountAgentMcp(app, opts);
}

function actorOf<E extends { Variables: FolioVariables }>(c: Context<E>): FolioActor {
  return c.get("folioActor");
}

function assertSetupProposalActor(store: FolioStore, actor: FolioActor, taskId: string): void {
  if (actor.kind === "agent") return;
  if (actor.kind !== "run" || actor.taskId !== taskId) {
    throw httpError(403, "forbidden", "agent.setup_token_forbidden");
  }
  const run = store.runs.getStageRun(actor.stageRunId);
  const stage = run ? store.workflow.getTaskStage(run.task_stage_id) : null;
  if (!stage || stage.task_id !== taskId || stage.allow_agent_submit_setup_proposal !== 1) {
    throw httpError(403, "setup_proposal_disabled", "agent.setup_stage_disabled");
  }
}

function taskDetail(opts: AgentApiOptions, id: string, actor: FolioActor) {
  const store = opts.store;
  const task = store.tasks.getTask(id);
  if (!task) throw httpError(404, "not_found", "task.not_found");
  const redactor = readRedactor(store);
  const evidences = listEvidence(store, id);
  const stages = store.workflow.listTaskStages(id);
  const archivedStages = store.workflow.listArchivedTaskStages(id);
  const runs = store.runs.listStageRuns(id);
  const currentRun = runs.find((run) => run.id === task.current_run_id) ?? null;
  const currentStage = stages.find((stage) => stage.id === task.current_stage_id) ?? null;
  const linkRows = store.tasks.listTaskLinks(id);
  const roleNames = store.roles.listRoleNamesByIds([...stages, ...archivedStages].map((stage) => stage.role_id));
  const redactResources = !(actor.kind === "agent" && actor.permissionSet.has("config:read"));
  return {
    task: presentTask(task),
    ...presentAgentTaskDetailExtensions(opts, task, stages, currentStage, currentRun, redactor, actor),
    evidences: redactEvidenceList(evidences, redactor),
    acceptanceChecklist: redactAcceptanceChecklist(buildChecklist(store, task, evidences), redactor),
    costSummary: summarizeTaskCost(task, runs, [...stages, ...archivedStages], new Date()),
    artifacts: store.collaboration.listArtifacts(id).map(presentArtifact),
    activity: store.collaboration.listActivity(id).filter(isPublicActivity).map((row) => presentActivity(row, redactor)),
    associations: store.tasks.listAssociations(id).map((row) => presentAssociation(row, redactor)),
    dispatches: store.tasks.listDispatches(id).map((row) => presentDispatch(row, redactor)),
    stages: stages.map((stage) => presentTaskStage(stage, roleNames, { redactResources })),
    archivedStages: archivedStages.map((stage) => presentTaskStage(stage, roleNames, { redactResources })),
    runs: runs.map((row) => presentStageRun(row, redactor)),
    comments: store.collaboration.listComments(id).map((row) => presentComment(row, redactor)),
    attachments: store.collaboration.listAttachments(id).map(presentAttachment),
    links: linkRows.map((row) => presentTaskLink(store, row, id)),
    ...summarizeTaskHierarchy(store, id, linkRows),
  };
}

function record(store: FolioStore, taskId: string, actor: FolioActor, kind: string, body: string): void {
  store.collaboration.insertActivity({ id: newId("act"), task_id: taskId, actor_type: "agent", actor_name: actor.name, kind, body, created_at: new Date().toISOString() });
}
function redactLegacyInput(
  store: FolioStore,
  actor: FolioActor,
  taskId: string,
  input: Record<string, unknown>,
): Record<string, unknown> {
  if (Object.keys(input).length === 0) return input;
  const run = actor.kind === "run"
    ? store.runs.getStageRun(actor.stageRunId)
    : (() => {
        const task = store.tasks.getTask(taskId);
        return task?.current_run_id ? store.runs.getStageRun(task.current_run_id) : null;
      })();
  return redactWebhookRunWrite(store, run, input);
}
function readJson(c: { req: { raw: Request } }): Promise<Record<string, unknown>> { return readJsonObject(c.req.raw, MAX_JSON_BYTES); }
function recheckRun(store: FolioStore, actor: FolioActor): void { if (actor.kind === "run") assertStageRunCurrent(store, actor.taskId, actor.stageRunId, actor.tokenId); }
async function readLoose(c: { req: { raw: Request } }): Promise<Record<string, unknown>> {
  try { return await readJsonObject(c.req.raw, MAX_JSON_BYTES); } catch (error) {
    if (error instanceof HttpError && error.status === 413) throw error;
    return {};
  }
}
