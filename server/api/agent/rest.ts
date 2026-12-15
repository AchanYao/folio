import { rm } from "node:fs/promises";
import type { Context, Hono } from "hono";
import type { TaskStatus } from "@shared/types.js";
import { summarizeTaskCost } from "../../domain/task-cost.js";
import type { DeskAgentActor, FolioActor, FolioVariables } from "../../actors.js";
import {
  approveTaskStage,
  createLink,
  createProject,
  createTaskAndMaybeStart,
  createTemplate,
  deleteLink,
  deleteProject,
  deleteTemplate,
  filteredTasks,
  rejectTaskStage,
  seedTemplates,
  patchTaskForActor,
  updateLink,
  updateProject,
  updateTemplate,
  type AdminOptions,
} from "./admin.js";
import { deleteTask, startTask, updateTask } from "../../domain/tasks/service.js";
import { mountAgentMcp } from "./mcp.js";
import { mountModelSwitchRoutes } from "../shared/model-switch.js";
import { readSchedulingSettings, saveSchedulingSettings } from "../../scheduling-settings.js";
import { declareFromAgent, eventStreamResponse, listEvents, readEventFilter, workflowActorFromAgent } from "../../task-event-http.js";
import { responseFinished } from "../../response-finished.js";
import { assertStageRunCurrent } from "../../domain/stage-run-guard.js";
import { listTemplateAudits, templateAuditLimit } from "../../admin-audit.js";
import { agentTemplateAudit, auditOriginOf } from "../../template-change.js";
import {
  addEvidenceForActor,
  addTaskComment,
  deliverForActor,
  linkedTaskContext,
  listVisibleTasks,
  readStageRuns,
  readTaskComments,
  readTaskContext,
  requireTaskAccess,
} from "./ops.js";
import { hashToken, newId } from "../../crypto.js";
import type { DeskStore } from "../../store/index.js";
import { HttpError } from "../../errors.js";
import { text } from "../../http/validate.js";
import { readExplained } from "../../paseo/explain.js";
import { readJsonObject } from "../../http-body.js";
import { mountEventRoutes, type EventApiOptions } from "../shared/events.js";
import { buildInbox } from "../../domain/inbox.js";
import { buildChecklist, listEvidence } from "../../domain/acceptance.js";
import { assertTaskNotClosed } from "../../domain/task-closure.js";
import { migrateTaskTemplate, previewTaskTemplateMigration } from "../../domain/template-migration.js";
import { presentSetupProposal, setupContext, submitSetupProposal } from "../../domain/setup-proposal.js";
import { listSetupHistory, readSetupHistorySession } from "../../domain/setup-history.js";
import { createOrReuseSetupTask } from "../../domain/setup-task.js";
import {
  presentActivity,
  presentArtifact,
  presentAssociation,
  presentAttachment,
  presentCloseTaskResult,
  presentComment,
  presentDispatch,
  presentProject,
  presentRunTaskContentUpdate,
  presentStageRun,
  presentTask,
  presentTaskLink,
  presentTaskStage,
  presentTemplate,
} from "../present.js";
import type { ConnectionSecrets } from "../../secrets.js";
import { MAX_JSON_BYTES, SUGGESTED_DAEMON_URL } from "@shared/types.js";
import { parseStreamingUpload } from "../../storage/multipart.js";
import { persistTaskAttachment, sendTaskAttachment, uploadFailure } from "../../storage/task-attachments.js";

type AgentApiOptions = AdminOptions & EventApiOptions & {
  secrets: ConnectionSecrets;
};

export function mountAgentApi<E extends { Variables: FolioVariables }>(app: Hono<E>, opts: AgentApiOptions): void {
  app.use("/api/agent/v1/*", async (c, next) => {
    if (c.req.method === "GET" && c.req.path === "/api/agent/v1/mcp") {
      c.header("Allow", "POST");
      return c.body(null, 405);
    }
    const header = c.req.header("authorization") ?? "";
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (!match?.[1]) throw new HttpError(401, "agent_auth", "代理接口需要 Bearer 令牌。浏览器会话不能代替它。");
    const raw = match[1].trim();
    if (raw.startsWith("folio_run_")) {
      const run = opts.store.auth.findRunTokenByHash(hashToken(raw));
      if (!run) throw new HttpError(401, "agent_auth", "令牌无效或已吊销。");
      assertStageRunCurrent(opts.store, run.task_id, run.stage_run_id, run.id);
      c.set("folioActor", { kind: "run", taskId: run.task_id, stageRunId: run.stage_run_id, tokenId: run.id, name: run.actor_name });
      await next();
      return;
    }
    const token = opts.store.auth.findTokenByHash(hashToken(raw));
    if (!token) throw new HttpError(401, "agent_auth", "令牌无效或已吊销。");
    c.set("folioActor", {
      kind: "agent",
      scope: "admin",
      name: token.name,
      tokenId: token.id,
      canApproveHumanStages: true,
    });
    await next();
  });

  app.get("/api/agent/v1/tasks", (c) => {
    const actor = actorOf(c);
    const tasks = actor.kind === "agent"
      ? filteredTasks(opts.store, {
          projectId: queryOf(c.req.query("projectId")),
          status: queryOf(c.req.query("status")),
          q: queryOf(c.req.query("q")),
          priority: queryOf(c.req.query("priority")),
        })
      : listVisibleTasks(opts.store, actor, {});
    return c.json({ tasks: tasks.map(presentTask) });
  });

  app.get("/api/agent/v1/tasks/:id/context", (c) => {
    return c.json(readTaskContext(opts.store, actorOf(c), c.req.param("id"), {
      mode: c.req.query("mode"), runId: c.req.query("runId"),
    }));
  });

  app.get("/api/agent/v1/tasks/:id/setup-proposal/context", (c) => {
    const actor = actorOf(c);
    const taskId = c.req.param("id");
    assertSetupProposalActor(opts.store, actor, taskId);
    return c.json(setupContext(opts.store, taskId, (connectionId) => {
      try {
        return opts.bridge.viewOne(connectionId).connection;
      } catch {
        return "unknown";
      }
    }));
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
    }, [...opts.secrets.allValues(), ...opts.bridge.knownSecrets()]);
    return c.json({ setupProposal: presentSetupProposal(opts.store, row) }, 201);
  });

  app.post("/api/agent/v1/setup-task", async (c) => {
    const actor = requireAdmin(c);
    const body = await readLoose(c);
    const language = body.language === undefined || body.language === null || body.language === "" ? "zh-CN" : body.language;
    if (language !== "zh-CN" && language !== "en") throw new HttpError(400, "bad_field", "language 只能是 zh-CN 或 en。");
    const outcome = await createOrReuseSetupTask(opts.store, opts.bridge, opts.engine, { kind: "agent", name: actor.name, allowWorkflowAdmin: true }, body, language);
    return c.json({ ...outcome, task: presentTask(outcome.task) }, outcome.created ? 201 : 200);
  });

  app.post("/api/agent/v1/tasks/:id/setup-proposal/history/sessions", async (c) => {
    const actor = actorOf(c);
    const taskId = c.req.param("id");
    assertSetupProposalActor(opts.store, actor, taskId);
    return c.json(await listSetupHistory(opts.store, opts.bridge, taskId, [...opts.secrets.allValues(), ...opts.bridge.knownSecrets()]));
  });

  app.post("/api/agent/v1/tasks/:id/setup-proposal/history/session", async (c) => {
    const actor = actorOf(c);
    const taskId = c.req.param("id");
    assertSetupProposalActor(opts.store, actor, taskId);
    const body = await readJson(c);
    return c.json(await readSetupHistorySession(opts.store, opts.bridge, taskId, body, [...opts.secrets.allValues(), ...opts.bridge.knownSecrets()]));
  });

  app.get("/api/agent/v1/tasks/:id/evidences", (c) => {
    const task = requireTaskAccess(opts.store, c.req.param("id"), actorOf(c));
    return c.json({ evidences: listEvidence(opts.store, task.id) });
  });

  app.post("/api/agent/v1/tasks/:id/evidences", async (c) => {
    const body = await readJson(c);
    return c.json(addEvidenceForActor(opts.store, actorOf(c), c.req.param("id"), body, opts.bridge.knownSecrets()), 201);
  });

  app.get("/api/agent/v1/tasks/:id/comments/:commentId", (c) => {
    const actor = actorOf(c);
    return c.json(readTaskComments(opts.store, actor, c.req.param("id"), { commentId: c.req.param("commentId") }));
  });

  app.get("/api/agent/v1/tasks/:id/comments", (c) => {
    const actor = actorOf(c);
    return c.json(readTaskComments(opts.store, actor, c.req.param("id"), {
      limit: c.req.query("limit"),
      beforeId: c.req.query("beforeId"),
      full: c.req.query("full"),
    }));
  });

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
    const actor = actorOf(c);
    const taskId = c.req.param("id");
    const linkedTaskId = c.req.param("linkedTaskId");
    requireTaskAccess(opts.store, taskId, actor);
    const linked = opts.store.tasks.listTaskLinks(taskId).some((link) => link.source_task_id === linkedTaskId || link.target_task_id === linkedTaskId);
    if (!linked) throw new HttpError(403, "not_linked", "任务没有关联。");
    const row = opts.store.collaboration.getAttachment(c.req.param("attId"));
    if (!row || row.task_id !== linkedTaskId) throw new HttpError(404, "not_found", "附件不存在。");
    return sendTaskAttachment(c, opts, linkedTaskId, row.id);
  });

  app.get("/api/agent/v1/tasks/:id", (c) => {
    const actor = actorOf(c);
    const task = requireTaskAccess(opts.store, c.req.param("id"), actor);
    return c.json(taskDetail(opts.store, task.id));
  });

  app.post("/api/agent/v1/tasks/:id/comments", async (c) => {
    const actor = actorOf(c);
    const body = await readJson(c);
    recheckRun(opts.store, actor);
    return c.json({ comment: presentComment(addTaskComment(opts.store, actor, c.req.param("id"), body.body, [...opts.secrets.allValues(), ...opts.bridge.knownSecrets()])) }, 201);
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
      if (parsed.size === 0) throw new HttpError(400, "bad_file", "附件是空的。");
      const row = await persistTaskAttachment(opts, {
        taskId: task.id,
        stageRunId: actor.kind === "run" ? actor.stageRunId : null,
        uploadedByType: "agent",
        uploadedByName: actor.name,
        filename: parsed.filename,
        mime: parsed.mime,
        filePath: parsed.filePath,
        size: parsed.size,
        sha256: parsed.sha256,
        tokenId: actor.kind === "run" ? actor.tokenId : null,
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
    const task = await deliverForActor(opts.store, opts.engine, actor, c.req.param("id"), body, responseFinished(c.env));
    return c.json({ task: presentTask(task) });
  });

  app.get("/api/agent/v1/task-events", (c) => {
    const actor = actorOf(c);
    if (actor.kind !== "agent") throw new HttpError(403, "forbidden", "阶段令牌不能读取事件流。", undefined, "Stage tokens cannot read the event stream.");
    return c.json(listEvents(opts.store, readEventFilter(c)));
  });

  app.get("/api/agent/v1/task-events/stream", (c) => {
    const actor = actorOf(c);
    if (actor.kind !== "agent") throw new HttpError(403, "forbidden", "阶段令牌不能读取事件流。", undefined, "Stage tokens cannot read the event stream.");
    return eventStreamResponse(opts.store, readEventFilter(c), c.req.raw.signal);
  });

  app.post("/api/agent/v1/tasks/:id/stage-wait", async (c) => {
    const actor = actorOf(c);
    recheckRun(opts.store, actor);
    return c.json(await declareFromAgent(opts.engine, actor, c.req.param("id"), await readJson(c)));
  });

  app.post("/api/agent/v1/tasks/:id/stage-wait/cancel", async (c) => {
    const actor = requireAdmin(c);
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
      throw new HttpError(403, "forbidden", "阶段令牌只能访问自己的任务。");
    }
    return c.json(await opts.engine.spawnChildTasks(c.req.param("id"), workflowActorFromAgent(actor), await readJson(c)), 201);
  });

  app.post("/api/agent/v1/tasks/:id/reject", async (c) => {
    const actor = actorOf(c);
    if (actor.kind !== "run") throw new HttpError(403, "forbidden", "只有阶段令牌可以自动打回。");
    if (actor.taskId !== c.req.param("id")) throw new HttpError(403, "forbidden", "阶段令牌只能访问自己的任务。");
    const body = await readJson(c);
    await opts.engine.rejectByRunToken(actor, { reason: body.reason, targetStageId: body.targetStageId });
    const task = opts.store.tasks.getTask(actor.taskId);
    if (!task) throw new HttpError(404, "not_found", "任务不存在。");
    return c.json({ task: presentTask(task) });
  });

  app.post("/api/agent/v1/tasks/:id/progress", async (c) => {
    const actor = actorOf(c);
    const body = await readLoose(c);
    recheckRun(opts.store, actor);
    if ("status" in body || body.done === true) throw new HttpError(403, "human_accept_required", "代理不能改任务状态，也不能把自己标成完成。");
    const note = text(body.note, "进度", 1, 4000);
    const now = new Date().toISOString();
    const taskId = c.req.param("id");
    opts.store.transaction(() => {
      const task = requireTaskAccess(opts.store, taskId, actor);
      assertTaskNotClosed(task);
      if (task.status === "done") throw new HttpError(409, "already_done", "任务已完成，代理不能再改。");
      const nextStatus: TaskStatus = task.status === "backlog" ? "in_progress" : task.status;
      opts.store.tasks.updateTask(task.id, {
        status: nextStatus,
        ...(body.nextAction === undefined ? {} : { next_action: text(body.nextAction, "下一步", 0, 500) }),
        updated_at: now,
      });
      record(opts.store, task.id, actor, "progress", note);
    });
    return c.json({ task: presentTask(opts.store.tasks.getTask(taskId)!) });
  });

  app.post("/api/agent/v1/tasks/:id/artifacts", async (c) => {
    const actor = actorOf(c);
    const taskId = c.req.param("id");
    requireTaskAccess(opts.store, taskId, actor);
    const body = await readLoose(c);
    const row = opts.store.transaction(() => {
      recheckRun(opts.store, actor);
      const task = requireTaskAccess(opts.store, taskId, actor);
      assertTaskNotClosed(task);
      const row = {
        id: newId("art"),
        task_id: task.id,
        label: text(body.label, "产物名称", 1, 120),
        href: hrefOf(body.href),
        created_by: actor.name,
        created_at: new Date().toISOString(),
      };
      opts.store.collaboration.insertArtifact(row);
      record(opts.store, task.id, actor, "artifact", `提交产物：${row.label}`);
      return row;
    });
    return c.json({ artifact: presentArtifact(row) }, 201);
  });

  app.post("/api/agent/v1/tasks/:id/submit", async (c) => {
    const actor = actorOf(c);
    const body = await readLoose(c);
    recheckRun(opts.store, actor);
    const note = text(body.note ?? "提交验收。", "说明", 0, 2000);
    const now = new Date().toISOString();
    const taskId = c.req.param("id");
    opts.store.transaction(() => {
      const task = requireTaskAccess(opts.store, taskId, actor);
      assertTaskNotClosed(task);
      if (task.status === "done") throw new HttpError(409, "already_done", "任务已完成，不能再次提交成完成。");
      if (opts.store.workflow.taskHasStages(task.id)) {
        throw new HttpError(409, "workflow_managed", "有流程的任务不能用旧提交入口改成待验收。");
      }
      opts.store.tasks.updateTask(task.id, { status: "awaiting_review", updated_at: now });
      record(opts.store, task.id, actor, "submitted", note || "提交验收。等待人决定，不是完成。");
    });
    return c.json({ task: presentTask(opts.store.tasks.getTask(taskId)!) });
  });

  app.post("/api/agent/v1/tasks/:id/accept", (c) => {
    const actor = actorOf(c);
    if (actor.kind === "agent") {
      const runId = opts.store.tasks.getTask(c.req.param("id"))?.current_run_id;
      if (runId && opts.store.runs.getStageRun(runId)?.paseo_unreachable_at) {
        throw new HttpError(409, "paseo_unreachable", "与 Paseo 通信中断，恢复查证前不能执行此操作。");
      }
    }
    throw new HttpError(403, "human_accept_required", "验收只能由人在界面上完成。");
  });

  app.post("/api/agent/v1/tasks/:id/done", (c) => {
    actorOf(c);
    throw new HttpError(403, "human_accept_required", "没有把任务标成完成的代理接口。");
  });

  app.get("/api/agent/v1/inbox", (c) => {
    requireAdmin(c);
    return c.json({ items: buildInbox(opts.store) });
  });

  app.get("/api/agent/v1/projects", (c) => {
    requireAdmin(c);
    return c.json({ projects: opts.store.tasks.listProjects().map((row) => presentProject(opts.store, row)) });
  });

  app.post("/api/agent/v1/projects", async (c) => {
    requireAdmin(c);
    const body = await readJson(c);
    return c.json({ project: presentProject(opts.store, createProject(opts.store, body)) }, 201);
  });

  app.patch("/api/agent/v1/projects/:id", async (c) => {
    requireAdmin(c);
    const body = await readJson(c);
    return c.json({ project: presentProject(opts.store, await updateProject(opts, c.req.param("id"), body)) });
  });

  app.delete("/api/agent/v1/projects/:id", async (c) => {
    requireAdmin(c);
    await deleteProject(opts, c.req.param("id"));
    return c.json({ ok: true });
  });

  app.get("/api/agent/v1/settings/scheduling", (c) => {
    requireAdmin(c);
    return c.json(readSchedulingSettings(opts.store));
  });

  app.patch("/api/agent/v1/settings/scheduling", async (c) => {
    requireAdmin(c);
    const body = await readJson(c);
    return c.json(saveSchedulingSettings(opts.store, body, new Date().toISOString()));
  });

  app.get("/api/agent/v1/templates", (c) => {
    requireAdmin(c);
    return c.json({ templates: opts.store.templates.listWorkflowTemplates().map((row) => presentTemplate(opts.store, row)) });
  });

  app.post("/api/agent/v1/templates/seed-defaults", (c) => {
    requireAdmin(c);
    const seeded = seedTemplates(opts.store);
    return c.json({ template: presentTemplate(opts.store, seeded.row), created: seeded.created }, seeded.created ? 201 : 200);
  });

  app.post("/api/agent/v1/templates", async (c) => {
    const actor = requireAdmin(c);
    const body = await readJson(c);
    return c.json({ template: presentTemplate(opts.store, createTemplate(opts.store, body, agentTemplateAudit(actor, "admin_rest", "admin_rest"))) }, 201);
  });

  app.get("/api/agent/v1/templates/:id", (c) => {
    requireAdmin(c, "forbidden");
    const row = opts.store.templates.getWorkflowTemplate(c.req.param("id"));
    if (!row) throw new HttpError(404, "not_found", "流程模板不存在。");
    return c.json({ template: presentTemplate(opts.store, row) });
  });

  app.get("/api/agent/v1/templates/:id/references", (c) => {
    requireAdmin(c, "forbidden");
    const preview = opts.store.templates.previewWorkflowTemplateReferences(c.req.param("id"));
    if (!preview) throw new HttpError(404, "not_found", "流程模板不存在。");
    return c.json(preview);
  });

  app.patch("/api/agent/v1/templates/:id", async (c) => {
    const actor = requireAdmin(c);
    const body = await readJson(c);
    return c.json({ template: presentTemplate(opts.store, updateTemplate(opts.store, c.req.param("id"), body, agentTemplateAudit(actor, "admin_rest", auditOriginOf(body, "admin_rest")))) });
  });

  app.get("/api/agent/v1/templates/:id/audits", (c) => {
    requireAdmin(c, "forbidden");
    const id = c.req.param("id");
    if (!opts.store.templates.getWorkflowTemplate(id)) throw new HttpError(404, "not_found", "流程模板不存在。");
    return c.json({ audits: listTemplateAudits(opts.store.audit, id, templateAuditLimit(c.req.query("limit"))) });
  });

  app.delete("/api/agent/v1/templates/:id", (c) => {
    const actor = requireAdmin(c, "forbidden");
    const deleted = deleteTemplate(opts.store, c.req.param("id"), {
      actorType: "agent",
      actorName: actor.name,
      actorTokenId: actor.tokenId,
      entry: "admin_rest",
    });
    return c.json({ ok: true, ...deleted });
  });

  app.post("/api/agent/v1/tasks", async (c) => {
    const actor = requireAdmin(c);
    const body = await readJson(c);
    const created = await createTaskAndMaybeStart(opts, actor, body);
    return c.json({
      task: presentTask(created.task),
      started: created.started,
      ...(created.startError ? { startError: created.startError } : {}),
    }, 201);
  });

  app.patch("/api/agent/v1/tasks/:id", async (c) => {
    const body = await readJson(c);
    const actor = actorOf(c);
    if (actor.kind === "run") {
      if (c.req.param("id") !== actor.taskId) throw new HttpError(403, "forbidden", "阶段令牌只能访问自己的任务。");
      return c.json(presentRunTaskContentUpdate(await opts.engine.updateTaskContentByRun(actor, body)));
    }
    const admin = requireAdmin(c);
    return c.json({ task: presentTask(await updateTask(opts, admin, c.req.param("id"), body)) });
  });

  app.delete("/api/agent/v1/tasks/:id", async (c) => {
    requireAdmin(c);
    await deleteTask(opts, c.req.param("id"));
    return c.json({ ok: true });
  });

  app.post("/api/agent/v1/tasks/:id/start", async (c) => {
    const actor = requireAdmin(c, "forbidden");
    const body = await readJsonObject(c.req.raw, MAX_JSON_BYTES, undefined, true);
    return c.json({ task: presentTask(await startTask(opts, { kind: "agent", name: actor.name, allowWorkflowAdmin: true }, c.req.param("id"), body, { allowCustom: true })) });
  });

  app.post("/api/agent/v1/tasks/:id/workflow/patch", async (c) => {
    const actor = actorOf(c);
    if (actor.kind !== "run") requireAdmin(c, "forbidden");
    const result = patchTaskForActor(opts.store, actor, c.req.param("id"), await readJson(c));
    await opts.engine.drainWaitingSlots(result.task.project_id);
    return c.json({ task: presentTask(result.task), stages: result.stages.map(presentTaskStage) });
  });

  app.post("/api/agent/v1/tasks/:id/close", async (c) => {
    const actor = requireAdmin(c, "forbidden");
    return c.json(presentCloseTaskResult(await opts.engine.closeTask(c.req.param("id"), { kind: "agent", name: actor.name, allowWorkflowAdmin: true }, await readJson(c))));
  });

  app.get("/api/agent/v1/tasks/:id/template-migration/preview", (c) => {
    requireAdmin(c, "forbidden");
    return c.json(previewTaskTemplateMigration(opts.store, c.req.param("id"), c.req.query("scope")));
  });

  app.post("/api/agent/v1/tasks/:id/template-migration", async (c) => {
    const actor = requireAdmin(c, "forbidden");
    const body = await readJson(c);
    const result = migrateTaskTemplate(opts.store, c.req.param("id"), body.planToken, actor, body.scope);
    await opts.engine.drainWaitingSlots(result.task.project_id);
    return c.json({ task: presentTask(result.task), stages: result.stages.map(presentTaskStage) });
  });

  app.post("/api/agent/v1/tasks/:id/stages/:stageId/approve", async (c) => {
    const actor = requireAdmin(c);
    const body = await readJson(c);
    return c.json({ task: presentTask(await approveTaskStage(opts, actor, c.req.param("id"), c.req.param("stageId"), body)) });
  });

  app.post("/api/agent/v1/tasks/:id/stages/:stageId/reject", async (c) => {
    const actor = requireAdmin(c);
    const body = await readJson(c);
    return c.json({ task: presentTask(await rejectTaskStage(opts, actor, c.req.param("id"), c.req.param("stageId"), body)) });
  });

  app.post("/api/agent/v1/tasks/:id/reject-count/reset", async (c) => {
    const actor = requireAdmin(c);
    const body = await readJson(c);
    return c.json({ task: presentTask(opts.engine.resetRejectCount(c.req.param("id"), { kind: "agent", name: actor.name }, body.reason)) });
  });

  app.post("/api/agent/v1/tasks/:id/links", async (c) => {
    const actor = requireAdmin(c);
    const body = await readJson(c);
    const row = await createLink(opts, actor, c.req.param("id"), body);
    return c.json({ link: presentTaskLink(opts.store, row, c.req.param("id")) }, 201);
  });

  app.patch("/api/agent/v1/tasks/:id/links/:linkId", async (c) => {
    requireAdmin(c);
    const body = await readJson(c);
    const row = await updateLink(opts, c.req.param("id"), c.req.param("linkId"), body);
    return c.json({ link: presentTaskLink(opts.store, row, c.req.param("id")) });
  });

  app.delete("/api/agent/v1/tasks/:id/links/:linkId", async (c) => {
    requireAdmin(c);
    await deleteLink(opts, c.req.param("id"), c.req.param("linkId"));
    return c.json({ ok: true });
  });

  app.get("/api/agent/v1/connections", (c) => {
    requireAdmin(c);
    return c.json({ connections: opts.bridge.view(), suggestedUrl: SUGGESTED_DAEMON_URL });
  });

  app.get("/api/agent/v1/connections/:id/catalog", async (c) => {
    requireAdmin(c);
    const id = c.req.param("id");
    if (!opts.store.connections.getConnection(id)) throw new HttpError(404, "not_found", "连接不存在。");
    try {
      return c.json(await opts.bridge.listCatalog(id));
    } catch (error) {
      const explained = readExplained(error);
      if (explained) throw new HttpError(502, explained.code, explained.message, explained.hint);
      throw new HttpError(502, "paseo_unavailable", "暂时读不到这台 Paseo 的目录。");
    }
  });

  app.get("/api/agent/v1/schedules", async (c) => {
    requireAdmin(c);
    const connectionId = queryOf(c.req.query("connectionId"));
    if (connectionId && !opts.store.connections.getConnection(connectionId)) throw new HttpError(404, "not_found", "连接不存在。");
    return c.json({ hosts: await opts.bridge.listAllSchedules(connectionId) });
  });

  mountEventRoutes(app, "/api/agent/v1", opts, (c) => {
    requireAdmin(c);
  }, false);
  mountModelSwitchRoutes(app, "/api/agent/v1/model-switch", { store: opts.store, secrets: () => opts.bridge.knownSecrets() }, (c) => {
    const actor = requireAdmin(c);
    return { actorType: "agent", actorName: actor.name, actorTokenId: actor.tokenId, entry: "admin_rest" };
  });
  mountAgentMcp(app, opts);
}

function actorOf<E extends { Variables: FolioVariables }>(c: Context<E>): FolioActor {
  return c.get("folioActor");
}

function assertSetupProposalActor(store: DeskStore, actor: FolioActor, taskId: string): void {
  if (actor.kind === "agent") return;
  if (actor.kind !== "run" || actor.taskId !== taskId) {
    throw new HttpError(403, "forbidden", "当前令牌不能提交初始化方案。", undefined, "This token cannot submit a setup proposal.");
  }
  const run = store.runs.getStageRun(actor.stageRunId);
  const stage = run ? store.workflow.getTaskStage(run.task_stage_id) : null;
  if (!stage || stage.task_id !== taskId || stage.allow_agent_submit_setup_proposal !== 1) {
    throw new HttpError(403, "setup_proposal_disabled", "当前阶段不能提交初始化方案。", undefined, "This stage cannot submit a setup proposal.");
  }
}

function requireAdmin<E extends { Variables: FolioVariables }>(c: Context<E>, errorCode = "admin_required"): DeskAgentActor {
  const actor = actorOf(c);
  if (actor.kind !== "agent") throw new HttpError(403, errorCode, "这个接口只对 admin 令牌开放。");
  return actor;
}

function taskDetail(store: DeskStore, id: string) {
  const task = store.tasks.getTask(id);
  if (!task) throw new HttpError(404, "not_found", "任务不存在。");
  const evidences = listEvidence(store, id);
  const stages = store.workflow.listTaskStages(id);
  const archivedStages = store.workflow.listArchivedTaskStages(id);
  const runs = store.runs.listStageRuns(id);
  return {
    task: presentTask(task),
    evidences,
    acceptanceChecklist: buildChecklist(store, task, evidences),
    costSummary: summarizeTaskCost(task, runs, [...stages, ...archivedStages], new Date()),
    artifacts: store.collaboration.listArtifacts(id).map(presentArtifact),
    activity: store.collaboration.listActivity(id).map(presentActivity),
    associations: store.tasks.listAssociations(id).map(presentAssociation),
    dispatches: store.tasks.listDispatches(id).map(presentDispatch),
    stages: stages.map(presentTaskStage),
    archivedStages: archivedStages.map(presentTaskStage),
    runs: runs.map(presentStageRun),
    comments: store.collaboration.listComments(id).map(presentComment),
    attachments: store.collaboration.listAttachments(id).map(presentAttachment),
    links: store.tasks.listTaskLinks(id).map((row) => presentTaskLink(store, row, id)),
  };
}

function record(store: DeskStore, taskId: string, actor: FolioActor, kind: string, body: string): void {
  store.collaboration.insertActivity({
    id: newId("act"),
    task_id: taskId,
    actor_type: "agent",
    actor_name: actor.name,
    kind,
    body,
    created_at: new Date().toISOString(),
  });
}

function readJson(c: { req: { raw: Request } }): Promise<Record<string, unknown>> {
  return readJsonObject(c.req.raw, MAX_JSON_BYTES);
}

function recheckRun(store: DeskStore, actor: FolioActor): void {
  if (actor.kind !== "run") return;
  assertStageRunCurrent(store, actor.taskId, actor.stageRunId, actor.tokenId);
}

async function readLoose(c: { req: { raw: Request } }): Promise<Record<string, unknown>> {
  try {
    return await readJsonObject(c.req.raw, MAX_JSON_BYTES);
  } catch (error) {
    if (error instanceof HttpError && error.status === 413) throw error;
    return {};
  }
}

function hrefOf(value: unknown): string {
  const href = text(value, "链接", 1, 2000);
  if ([...href].some((char) => char.charCodeAt(0) < 32)) throw new HttpError(400, "bad_href", "链接里不能有控制字符。");
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) && !/^https?:/i.test(href)) throw new HttpError(400, "bad_href", "只接受 http(s) 链接，或本机路径。");
  return href;
}

function queryOf(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}
