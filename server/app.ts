import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { displayNameIssue } from "@shared/human-identity.js";
import { catalogRootKey } from "@shared/catalog-root.js";
import { FOLIO_LANGUAGE_HEADER, isTaskStatus, isWorkflowState, SUGGESTED_DAEMON_URL, type TaskStatus } from "@shared/types.js";
import type { AgentViewDto, TaskCurrentAgentDto } from "@shared/types.js";
import { hashToken, newId, newToken, verifySecret } from "./crypto.js";
import { isUnreconciledRun, type DeskStore, type TaskRow, type TokenRow } from "./db.js";
import { buildInbox } from "./domain/inbox.js";
import { buildChecklist, buildEvidencePack, setAcceptanceCheck } from "./domain/acceptance.js";
import { summarizeTaskCost } from "./domain/task-cost.js";
import { dispatchTask } from "./domain/dispatch.js";
import { readStageStopReason } from "./domain/stage-stop.js";
import { redactSensitiveText } from "./redact.js";
import { canAcceptUnstagedTask, closedUpstreamTasks, humanAcceptanceAction, isBlockSatisfied, observedPermissions, type WorkflowEngine } from "./domain/workflow.js";
import { presentStageWait } from "./domain/stage-waits.js";
import { eventStreamResponse, listEvents, readEventFilter } from "./task-event-http.js";
import { assertTaskNotClosed, isTaskClosed } from "./domain/task-closure.js";
import { ExternalHttpError, HttpError } from "./errors.js";
import { humanName } from "./human-name.js";
import { browserLanguage, englishErrorMessage, errorBody, explainedErrorBody, LEGACY_LANGUAGE, requestLanguage, type RequestLanguage } from "./i18n.js";
import type { FolioActor } from "./actors.js";
import { mountAgentApi } from "./agent-api.js";
import { mountHumanEventApi } from "./events-api.js";
import { mountHumanModelSwitchApi } from "./model-switch-api.js";
import { mountScheduleApi } from "./schedules-api.js";
import { presentActivity, presentArtifact, presentAssociation, presentDispatch, presentProject, presentTask, presentToken } from "./present.js";
import { presentAttachment, presentComment, presentStageRun, presentTaskStage } from "./present.js";
import type { PaseoBridge } from "./paseo/bridge.js";
import type { ConnectionSecrets } from "./secrets.js";
import { relayPlace, resolveConnectionTarget, type ResolvedConnection } from "./paseo/target.js";
import { resolveCurrentWorkspace } from "./paseo/current-workspace.js";
import { resolveListedCurrentAgents } from "./paseo/current-agent.js";
import { isAcceptedRequestHost, requestHostname } from "./url.js";
import { schedulePendingAttachmentDeleteDrain, type AttachmentStorage } from "./storage/attachments.js";
import { mountWorkflowApi, presentHumanTaskLink, taskTemplatePreference, taskTemplatePreferencePatch } from "./workflow-api.js";
import { assertWorktreePreferenceEditable, parseProjectWorktreeEnabled, parseSchedulingPolicy, parseWorktreeBase, startWorktreeFromBody, taskWorktreeColumns } from "./project-fields.js";
import { parsePriorityFilter, priorityForCreate, priorityForPatch } from "./priority.js";
import { ownerHashKey } from "./site-passphrase.js";
import { mountShareApi } from "./share-api.js";
import { assertProjectDeletable, resolveTaskProject } from "./default-project.js";

const COOKIE = "folio_session";
const SESSION_MS = 1000 * 60 * 60 * 24 * 14;

export type DeskAppOptions = {
  store: DeskStore;
  bridge: PaseoBridge;
  secrets: ConnectionSecrets;
  demo: boolean;
  dataDirName: string;
  sdkVersion: string;
  sdkPin: string;
  waitTimeoutMs?: number;
  serveClient?: boolean;
  clientDir?: string;
  allowedHosts: Record<string, true>;
  storage: AttachmentStorage;
  engine: WorkflowEngine;
  paseoWebBaseUrl: string;
  beforeShareWrite?: () => void | Promise<void>;
};

type Human = { kind: "human"; name: string };

type AppEnv = { Variables: { folioActor: FolioActor; allowedHosts: Record<string, true>; requestLanguage: RequestLanguage } };

export function createApp(opts: DeskAppOptions): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const waitTimeoutMs = opts.waitTimeoutMs ?? 10 * 60 * 1000;

  app.onError((error, c) => {
    const language = c.get("requestLanguage") ?? LEGACY_LANGUAGE;
    if (error instanceof HttpError) {
      return c.json({ error: errorBody(error, language, error instanceof ExternalHttpError) }, error.status as 400);
    }
    console.error("[folio]", error instanceof Error ? error.name : "error");
    return c.json({ error: errorBody({ code: "internal", message: "服务器内部错误。" }, language) }, 500);
  });

  app.use("*", async (c, next) => {
    const pathname = c.req.path;
    if (pathname.startsWith("/api/") && !pathname.startsWith("/api/agent/") && !pathname.startsWith("/api/hooks/")) {
      c.set("requestLanguage", requestLanguage(c.req.header(FOLIO_LANGUAGE_HEADER)));
    }
    c.header("X-Content-Type-Options", "nosniff");
    c.set("allowedHosts", opts.allowedHosts);
    c.header("Referrer-Policy", "no-referrer");
    c.header("X-Frame-Options", "DENY");
    c.header("Cache-Control", "no-store");
    const urlHost = new URL(c.req.url).hostname;
    const headerHost = c.req.header("host");
    if (!isAcceptedRequestHost(urlHost, opts.allowedHosts) || (headerHost && !isAcceptedRequestHost(headerHost, opts.allowedHosts))) {
      throw new HttpError(403, "loopback_only", "Folio 只接受环回地址或已允许的主机名。");
    }
    await next();
  });

  app.get("/health", (c) => c.json({ ok: true, demo: opts.demo, sdk: opts.sdkVersion }));

  app.get("/api/meta", (c) =>
    c.json({
      name: "Folio",
      demo: opts.demo,
      authRequired: opts.demo || Boolean(opts.store.getSetting(ownerHashKey)),
      dataDirName: opts.dataDirName,
      sdkVersion: opts.sdkVersion,
      sdkPin: opts.sdkPin,
      sdkOk: opts.sdkVersion === opts.sdkPin,
      suggestedUrl: SUGGESTED_DAEMON_URL,
    }),
  );

  app.post("/api/auth/login", async (c) => {
    assertOrigin(c);
    const body = await readBody(c);
    const hash = opts.store.getSetting(ownerHashKey);
    if (!opts.demo && !hash) throw new HttpError(400, "auth_not_required", "当前站点未启用口令。");
    const passphrase = text(body.passphrase, "口令", 1, 200);
    const badPassphrase = new HttpError(401, "bad_passphrase", "口令不对。", opts.demo
      ? "示例站点口令为 demo-owner。"
      : "请核对口令后重试。");
    if (!hash || !verifySecret(passphrase, hash)) throw badPassphrase;
    const session = opts.store.transaction(() => {
      // Recheck after taking the SQLite writer lock: a concurrent CLI rotation must win.
      const current = opts.store.getSetting(ownerHashKey);
      if (current !== hash) throw badPassphrase;
      return createSession(opts.store);
    });
    setSessionCookie(c, session.id);
    return c.json({ csrf: session.csrf, humanName: humanName(opts.store) });
  });

  app.post("/api/auth/logout", (c) => {
    const session = readSession(c, opts.store);
    if (session) {
      assertOrigin(c);
      assertCsrf(c, session.csrf);
      opts.store.deleteSession(session.id);
    }
    deleteCookie(c, COOKIE, { path: "/" });
    return c.json({ ok: true });
  });

  app.get("/api/auth/me", (c) => {
    const authRequired = opts.demo || Boolean(opts.store.getSetting(ownerHashKey));
    const existing = readSession(c, opts.store);
    if (existing) return c.json({ humanName: humanName(opts.store), csrf: existing.csrf, demo: opts.demo, authRequired });
    // Hono routes HEAD through the GET handler. Only an actual GET can bootstrap a session.
    if (authRequired || c.req.method !== "GET") throw sessionRequired();
    const session = opts.store.transaction(() => {
      if (opts.store.getSetting(ownerHashKey)) throw sessionRequired();
      return createSession(opts.store);
    });
    setSessionCookie(c, session.id);
    return c.json({ humanName: humanName(opts.store), csrf: session.csrf, demo: false, authRequired: false });
  });

  app.get("/api/profile", (c) => {
    requireHuman(c, opts.store);
    return c.json({ humanName: humanName(opts.store) });
  });

  app.patch("/api/profile", async (c) => {
    requireHuman(c, opts.store);
    const body = await readBody(c);
    const name = profileName(body.name);
    opts.store.setSetting("human_name", name);
    return c.json({ humanName: name });
  });

  app.get("/api/inbox", (c) => {
    requireHuman(c, opts.store);
    const language = c.get("requestLanguage") ?? LEGACY_LANGUAGE;
    return c.json({ items: buildInbox(opts.store, language.explicit ? language.language : undefined) });
  });

  app.get("/api/projects", (c) => {
    requireHuman(c, opts.store);
    return c.json({ projects: opts.store.listProjects().map((row) => presentProject(opts.store, row)) });
  });

  app.post("/api/projects", async (c) => {
    const actor = requireHuman(c, opts.store);
    const body = await readBody(c);
    const now = new Date().toISOString();
    if (body.importPaseo !== undefined && typeof body.importPaseo !== "boolean") {
      throw new HttpError(400, "bad_field", "导入标记需要是布尔值。", undefined, "The import flag must be true or false.");
    }
    if (body.importPaseo === true) {
      // The catalog supplies the name, host, and root. Other fields stay at the
      // normal create defaults so a half-filled manual draft is neither applied nor overwritten.
      const connectionId = projectRef(opts.store, body.defaultConnectionId, "connection");
      if (!connectionId) {
        throw new HttpError(400, "import_connection_required", "导入需要选择宿主机。", undefined, "Choose a host to import.");
      }
      const name = text(body.name, "项目名", 1, 80);
      const cwd = text(body.defaultCwd, "默认目录", 1, 2000);
      const row = opts.store.transaction(() => {
        const key = catalogRootKey(cwd);
        const taken = opts.store.listProjects().some((item) => item.default_connection_id === connectionId && catalogRootKey(item.default_cwd) === key);
        if (taken) {
          throw new HttpError(
            409,
            "project_root_taken",
            "这台宿主机上已有使用该根目录的项目，没有新增或覆盖。",
            undefined,
            "This host already has a project with that root directory. Nothing was added or overwritten.",
          );
        }
        const created = {
          id: newId("prj"),
          name,
          summary: "",
          default_template_id: null,
          default_connection_id: connectionId,
          default_cwd: cwd,
          max_concurrency: 0,
          scheduling_policy: "continue_current" as const,
          worktree_base: null,
          worktree_enabled: 1,
          created_at: now,
          updated_at: now,
        };
        opts.store.insertProject(created);
        return created;
      });
      return c.json({ project: presentProject(opts.store, row), actor: actor.name }, 201);
    }
    const row = {
      id: newId("prj"),
      name: text(body.name, "项目名", 1, 80),
      summary: text(body.summary ?? "", "简介", 0, 500),
      default_template_id: projectRef(opts.store, body.defaultTemplateId, "template"),
      default_connection_id: projectRef(opts.store, body.defaultConnectionId, "connection"),
      default_cwd: body.defaultCwd === undefined ? "" : text(body.defaultCwd, "默认目录", 0, 2000),
      max_concurrency: concurrencyOf(body.maxConcurrency),
      scheduling_policy: parseSchedulingPolicy(body.schedulingPolicy) ?? "continue_current",
      worktree_base: parseWorktreeBase(body.worktreeBase) ?? null,
      worktree_enabled: parseProjectWorktreeEnabled(body.worktreeEnabled) ?? 1,
      created_at: now,
      updated_at: now,
    };
    opts.store.insertProject(row);
    return c.json({ project: presentProject(opts.store, row), actor: actor.name }, 201);
  });

  app.patch("/api/projects/:id", async (c) => {
    requireHuman(c, opts.store);
    const body = await readBody(c);
    const name = body.name === undefined ? undefined : text(body.name, "项目名", 1, 80);
    const summary = body.summary === undefined ? undefined : text(body.summary, "简介", 0, 500);
    const defaultTemplateId = body.defaultTemplateId === undefined ? undefined : projectRef(opts.store, body.defaultTemplateId, "template");
    const defaultConnectionId = body.defaultConnectionId === undefined ? undefined : projectRef(opts.store, body.defaultConnectionId, "connection");
    const defaultCwd = body.defaultCwd === undefined ? undefined : text(body.defaultCwd, "默认目录", 0, 2000);
    const worktreeBase = parseWorktreeBase(body.worktreeBase);
    const worktreeEnabled = parseProjectWorktreeEnabled(body.worktreeEnabled);
    const current = opts.store.getProject(c.req.param("id"));
    if (!current) throw new HttpError(404, "not_found", "项目不存在。");
    const maxConcurrency = body.maxConcurrency === undefined ? current.max_concurrency : concurrencyOf(body.maxConcurrency);
    const schedulingPolicy = parseSchedulingPolicy(body.schedulingPolicy);
    const now = new Date().toISOString();
    opts.store.updateProject(current.id, {
      name: name === undefined ? current.name : name,
      summary: summary === undefined ? current.summary : summary,
      default_template_id: defaultTemplateId === undefined ? current.default_template_id : defaultTemplateId,
      default_connection_id: defaultConnectionId === undefined ? current.default_connection_id : defaultConnectionId,
      default_cwd: defaultCwd === undefined ? current.default_cwd : defaultCwd,
      max_concurrency: maxConcurrency,
      scheduling_policy: schedulingPolicy,
      worktree_base: worktreeBase,
      worktree_enabled: worktreeEnabled,
      updated_at: now,
    });
    const saved = opts.store.getProject(current.id);
    if (!saved) throw new HttpError(404, "not_found", "项目不存在。");
    await opts.engine.noteConcurrency(saved.id, current.max_concurrency, saved.max_concurrency);
    return c.json({ project: presentProject(opts.store, saved) });
  });

  app.delete("/api/projects/:id", async (c) => {
    requireHuman(c, opts.store);
    const current = opts.store.getProject(c.req.param("id"));
    if (!current) throw new HttpError(404, "not_found", "项目不存在。");
    assertProjectDeletable(current.id);
    const dependents = opts.store.listTasks({ projectId: current.id }).flatMap((task) => opts.engine.dependentTaskIds(task.id));
    opts.store.deleteProject(current.id);
    schedulePendingAttachmentDeleteDrain(opts.store, opts.storage);
    await opts.engine.wakeTasks([...new Set(dependents)]);
    return c.json({ ok: true });
  });

  app.get("/api/tasks", (c) => {
    requireHuman(c, opts.store);
    const workflowState = c.req.query("workflowState");
    if (workflowState !== undefined && !isWorkflowState(workflowState)) {
      throw new HttpError(400, "bad_workflow_state", "无效的流程状态。");
    }
    const status = empty(c.req.query("status"));
    if (status && !isTaskStatus(status)) throw new HttpError(400, "bad_status", "不认识的状态。");
    const tasks = opts.store.listTasks({
      projectId: empty(c.req.query("projectId")),
      status,
      workflowState,
      q: empty(c.req.query("q")),
      priority: parsePriorityFilter(c.req.query("priority")),
    });
    const secrets = opts.secrets.allValues();
    const currentAgents = resolveListedCurrentAgents(opts.store, tasks, {
      observe: (connectionId, agentId, endpointGeneration) => opts.bridge.observeBoundAgent(connectionId, agentId, endpointGeneration),
      webBaseUrl: opts.paseoWebBaseUrl,
      secrets,
    });
    return c.json({ tasks: tasks.map((row) => presentListedTask(opts.store, row, currentAgents.get(row.id) ?? null)) });
  });

  app.post("/api/tasks", async (c) => {
    const actor = requireHuman(c, opts.store);
    const body = await readBody(c);
    const project = resolveTaskProject(opts.store, body.projectId);
    const status = body.status ? parseStatus(body.status, "patch") : "backlog";
    const now = new Date().toISOString();
    const row: TaskRow = {
      id: newId("tsk"),
      project_id: project.id,
      title: text(body.title, "标题", 1, 160),
      description: text(body.description ?? "", "说明", 0, 20000),
      status,
      owner_type: "human",
      owner_name: text(body.ownerName ?? actor.name, "负责人", 1, 40),
      owner_agent_key: null,
      reviewer_name: text(body.reviewerName ?? actor.name, "验收人", 1, 40),
      next_action: text(body.nextAction ?? "", "下一步", 0, 500),
      acceptance_criteria: text(body.acceptanceCriteria ?? "", "验收标准", 0, 4000),
      priority: priorityForCreate(body.priority),
      acceptance_checklist_revision: 0,
      template_id: null,
      archive_agent_on_stage_deliver: 0,
      archive_workspace_on_workflow_complete: 0,
      reuse_stage_agent: 0,
      current_stage_id: null,
      workflow_state: "idle",
      completed_at: null,
      closed_at: null,
      closed_by: null,
      close_reason: null,
      external_ref: null,
      external_url: "",
      external_source_id: null,
      external_namespace: null,
      current_run_id: null,
      auto_reject_count: 0,
      max_rejects: 3,
      reject_limit_prompt: "",
      auto_reject_source_stage_id: null,
      worktree_enabled: null,
      worktree_base: null,
      created_at: now,
      updated_at: now,
    };
    opts.store.transaction(() => opts.store.insertTask({ ...row, template_id: taskTemplatePreference(opts.store, body.templateId), ...taskWorktreeColumns(body) }));
    record(opts.store, row.id, actor, "created", "建立了任务。");
    opts.store.updateProject(project.id, { name: project.name, summary: project.summary, updated_at: now });
    return c.json({ task: presentTask(opts.store.getTask(row.id)!) }, 201);
  });

  app.get("/api/tasks/:id", (c) => {
    requireHuman(c, opts.store);
    return c.json(taskDetail(opts, c.req.param("id")));
  });

  app.get("/api/task-events", (c) => {
    requireHuman(c, opts.store);
    return c.json(listEvents(opts.store, readEventFilter(c)));
  });

  app.get("/api/task-events/stream", (c) => {
    requireHuman(c, opts.store);
    return eventStreamResponse(opts.store, readEventFilter(c), c.req.raw.signal);
  });

  app.post("/api/tasks/:id/stage-wait", async (c) => {
    const actor = requireHuman(c, opts.store);
    return c.json(await opts.engine.declareStageWait(c.req.param("id"), actor, await readBody(c)));
  });

  app.post("/api/tasks/:id/stage-wait/cancel", async (c) => {
    const actor = requireHuman(c, opts.store);
    const body = await readBody(c);
    const expected = body.expectedRunId;
    return c.json(await opts.engine.cancelStageWait(c.req.param("id"), actor, typeof expected === "string" || expected === null ? expected : undefined));
  });

  app.put("/api/tasks/:id/acceptance-checks/:itemKey", async (c) => {
    const actor = requireHuman(c, opts.store);
    if (!c.req.header("origin")) throw new HttpError(403, "origin", "来源不被接受。");
    const body = await readBody(c);
    const acceptanceChecklist = setAcceptanceCheck(opts.store, c.req.param("id"), c.req.param("itemKey"), body, actor.name);
    return c.json({ acceptanceChecklist });
  });

  app.post("/api/tasks/:id/close", async (c) => {
    const actor = requireHuman(c, opts.store);
    return c.json(await opts.engine.closeTask(c.req.param("id"), actor, await readBody(c)));
  });

  app.patch("/api/tasks/:id", async (c) => {
    const actor = requireHuman(c, opts.store);
    const id = c.req.param("id");
    const body = await readBody(c);
    if (body.projectId !== undefined && !opts.store.getProject(text(body.projectId, "项目", 1, 80))) {
      throw new HttpError(400, "bad_project", "项目不存在。");
    }
    let previousProject = "";
    const now = new Date().toISOString();
    opts.store.transaction(() => {
      const current = requireTask(opts.store, id);
      const templatePatch = taskTemplatePreferencePatch(opts.store, current, body);
      assertWorktreePreferenceEditable(current, opts.store.taskHasStages(current.id), body);
      assertTaskNotClosed(current);
      if (body.status !== undefined) parseStatus(body.status, "patch");
      const priority = priorityForPatch(body.priority);
      previousProject = current.project_id;
      if ((body.status === "done" || body.status === "awaiting_review") && opts.store.taskHasStages(current.id)) {
        throw new HttpError(409, "workflow_managed", "有流程的任务不能直接改成待验收或完成。");
      }
      if (
        body.status !== undefined &&
        opts.store.taskHasStages(current.id) &&
        (current.status === "done" || current.workflow_state === "completed") &&
        body.status !== current.status
      ) {
        throw new HttpError(409, "workflow_managed", "已完成的流程任务不能从看板改状态，请打回阶段重开。");
      }
      opts.store.updateTask(current.id, {
        ...templatePatch,
        ...taskWorktreeColumns(body),
        ...(priority === undefined ? {} : { priority }),
        ...(body.projectId === undefined ? {} : { project_id: text(body.projectId, "项目", 1, 80) }),
        ...(body.title === undefined ? {} : { title: text(body.title, "标题", 1, 160) }),
        ...(body.description === undefined ? {} : { description: text(body.description, "说明", 0, 20000) }),
        ...(body.status === undefined ? {} : { status: parseStatus(body.status, "patch") }),
        ...(body.ownerName === undefined ? {} : { owner_name: text(body.ownerName ?? actor.name, "负责人", 1, 40) }),
        ...(body.reviewerName === undefined ? {} : { reviewer_name: text(body.reviewerName, "验收人", 1, 40) }),
        ...(body.nextAction === undefined ? {} : { next_action: text(body.nextAction, "下一步", 0, 500) }),
        ...(body.acceptanceCriteria === undefined ? {} : { acceptance_criteria: text(body.acceptanceCriteria, "验收标准", 0, 4000) }),
        updated_at: now,
      });
      record(opts.store, current.id, actor, "updated", "更新了任务。");
    });
    const saved = opts.store.getTask(id);
    if (saved && saved.project_id !== previousProject) await opts.engine.noteProjectMove(saved.id, previousProject, saved.project_id);
    return c.json({ task: presentTask(opts.store.getTask(id)!) });
  });

  app.delete("/api/tasks/:id", async (c) => {
    requireHuman(c, opts.store);
    const current = requireTask(opts.store, c.req.param("id"));
    const dependents = opts.engine.dependentTaskIds(current.id);
    const projectId = current.project_id;
    opts.store.deleteTask(current.id);
    schedulePendingAttachmentDeleteDrain(opts.store, opts.storage);
    await opts.engine.wakeTasks(dependents);
    await opts.engine.drainWaitingSlots(projectId);
    return c.json({ ok: true });
  });

  app.post("/api/tasks/:id/accept", async (c) => {
    const actor = requireHuman(c, opts.store);
    const task = requireTask(opts.store, c.req.param("id"));
    assertTaskNotClosed(task);
    if (opts.store.taskHasStages(task.id)) {
      const body = await readBody(c);
      const expectedRunId = requiredRunId(body.expectedRunId);
      await opts.engine.acceptTask(task.id, { kind: "human", name: actor.name }, expectedRunId);
      return c.json({ task: presentTask(opts.store.getTask(task.id)!) });
    }
    const now = new Date().toISOString();
    opts.store.transaction(() => {
      const fresh = requireTask(opts.store, task.id);
      assertTaskNotClosed(fresh);
      if (opts.store.taskHasStages(fresh.id)) {
        throw new HttpError(409, "workflow_managed", "有流程的任务请按当前阶段验收。", undefined, "Accept this task through its current workflow stage.");
      }
      if (!canAcceptUnstagedTask(fresh)) {
        throw new HttpError(409, "not_awaiting", "只有待验收的任务可以验收通过。运行时结束不会自动变成完成。");
      }
      opts.store.updateTask(task.id, { status: "done", completed_at: now, auto_reject_count: 0, auto_reject_source_stage_id: null, updated_at: now });
      record(opts.store, task.id, actor, "accepted", `${actor.name} 验收通过。`, now);
    });
    await opts.engine.evaluateBlockedDependents(task.id);
    await opts.engine.drainWaitingSlots(task.project_id);
    return c.json({ task: presentTask(opts.store.getTask(task.id)!) });
  });

  app.post("/api/tasks/:id/reject", async (c) => {
    const actor = requireHuman(c, opts.store);
    const id = c.req.param("id");
    const body = await readBody(c);
    const note = text(body.note, "退回说明", 1, 2000);
    const now = new Date().toISOString();
    opts.store.transaction(() => {
      const task = requireTask(opts.store, id);
      assertTaskNotClosed(task);
      if (task.status !== "awaiting_review") throw new HttpError(409, "not_awaiting", "只有待验收的任务可以退回。");
      if (opts.store.taskHasStages(task.id)) throw new HttpError(409, "workflow_managed", "有流程的任务请打回具体阶段。");
      opts.store.updateTask(task.id, { status: "in_progress", updated_at: now });
      opts.store.resetAcceptanceChecks(task.id);
      record(opts.store, task.id, actor, "rejected", `退回：${note}`, now);
    });
    return c.json({ task: presentTask(opts.store.getTask(id)!) });
  });

  app.post("/api/tasks/:id/artifacts", async (c) => {
    const actor = requireHuman(c, opts.store);
    const id = c.req.param("id");
    const body = await readBody(c);
    const label = text(body.label, "产物名称", 1, 120);
    const href = hrefOf(body.href);
    const row = opts.store.transaction(() => {
      const task = requireTask(opts.store, id);
      assertTaskNotClosed(task);
      const row = insertArtifact(opts.store, task.id, { label, href }, actor.name);
      record(opts.store, id, actor, "artifact", `加上产物：${row.label}`);
      return row;
    });
    return c.json({ artifact: presentArtifact(row) }, 201);
  });

  app.post("/api/tasks/:id/associations", async (c) => {
    const actor = requireHuman(c, opts.store);
    const task = requireTask(opts.store, c.req.param("id"));
    const body = await readBody(c);
    const connectionId = text(body.connectionId, "连接", 1, 80);
    const agentId = text(body.agentId, "会话", 1, 200);
    const connection = opts.store.getConnection(connectionId);
    if (!connection) throw new HttpError(404, "not_found", "连接不存在。");
    const existing = opts.store.getAssociation(task.id, connectionId, agentId);
    if (existing) return c.json({ association: presentAssociation(existing) });
    const view = opts.bridge.viewOne(connectionId);
    const agent = view.agents.find((item) => item.id === agentId);
    if (!agent) {
      throw new HttpError(404, "agent_missing", "目录里还没有这个会话。请先连上并观察到真实状态，再关联。关联不会发送提示。");
    }
    if (view.freshness !== "live") {
      throw new HttpError(409, "stale_snapshot", "现在只有过期快照。请先恢复实时连接，再关联，以免把旧会话当成还在线。");
    }
    const row = {
      id: newId("asc"),
      task_id: task.id,
      connection_id: connectionId,
      agent_id: agentId,
      agent_title: agent.title || agent.id,
      created_at: new Date().toISOString(),
    };
    opts.store.insertAssociation(row);
    record(opts.store, task.id, actor, "associated", `关联了会话「${row.agent_title}」。还没有派发。`);
    return c.json({ association: presentAssociation(row) }, 201);
  });

  app.delete("/api/tasks/:id/associations/:associationId", (c) => {
    const actor = requireHuman(c, opts.store);
    const task = requireTask(opts.store, c.req.param("id"));
    const rows = opts.store.listAssociations(task.id);
    const row = rows.find((item) => item.id === c.req.param("associationId"));
    if (!row) throw new HttpError(404, "not_found", "关联不存在。");
    opts.store.deleteAssociation(row.id);
    record(opts.store, task.id, actor, "dissociated", `取消了和「${row.agent_title}」的关联。`);
    return c.json({ ok: true });
  });

  app.post("/api/tasks/:id/dispatch", async (c) => {
    const actor = requireHuman(c, opts.store);
    const task = requireTask(opts.store, c.req.param("id"));
    assertTaskNotClosed(task);
    if (opts.store.taskHasStages(task.id)) {
      throw new HttpError(409, "workflow_managed", "流程任务由工作流引擎自动派发，不支持手工旧派发。");
    }
    const body = await readBody(c);
    const row = await dispatchTask({
      store: opts.store,
      bridge: opts.bridge,
      taskId: task.id,
      connectionId: text(body.connectionId, "连接", 1, 80),
      agentId: text(body.agentId, "会话", 1, 200),
      idempotencyKey: text(body.idempotencyKey, "幂等键", 8, 80),
      allowInterrupt: Boolean(body.allowInterrupt),
      apiBase: `${new URL(c.req.url).origin}/api/agent/v1`,
      actorName: actor.name,
      waitTimeoutMs,
    });
    return c.json({ dispatch: presentDispatch(opts.store.getDispatch(row.id) ?? row) });
  });

  app.post("/api/tasks/:id/attach-session", async (c) => {
    const actor = requireHuman(c, opts.store);
    const body = await readBody(c);
    const sendPrompt = booleanOrUndefined(body.sendPrompt, "sendPrompt") ?? false;
    if (sendPrompt) {
      throw new HttpError(400, "send_prompt_unsupported", "关联游离会话只绑定观察，不能发送阶段提示词。", undefined,
        "Linking an unmanaged session only observes it and cannot send the stage prompt.");
    }
    const templateId = optionalTemplateId(body.templateId);
    const stageId = optionalId(body.stageId, "阶段");
    const templateStageId = optionalId(body.templateStageId, "模板阶段");
    if (stageId && templateStageId) {
      throw new HttpError(400, "bad_field", "阶段和模板阶段不能同时填写。", undefined, "Provide either a stage or a template stage, not both.");
    }
    const worktree = startWorktreeFromBody(body);
    const result = await opts.engine.attachExternalSession(c.req.param("id"), { kind: "human", name: actor.name }, {
      connectionId: text(body.connectionId, "连接", 1, 80),
      agentId: text(body.agentId, "会话", 1, 200),
      ...(stageId ? { stageId } : {}),
      ...(templateId !== undefined ? { templateId } : {}),
      ...(templateStageId ? { templateStageId } : {}),
      sendPrompt,
      worktree,
    });
    return c.json(result, 201);
  });

  app.get("/api/tokens", (c) => {
    requireHuman(c, opts.store);
    return c.json({ tokens: opts.store.listTokens().map(presentToken) });
  });

  app.post("/api/tokens", async (c) => {
    requireHuman(c, opts.store);
    const body = await readBody(c);
    const name = text(body.name, "令牌名", 1, 40);
    if (body.scope !== undefined && body.scope !== "admin") {
      throw new HttpError(400, "bad_scope", "客户端令牌只支持 admin 权限。");
    }
    if (body.canApproveHumanStages !== undefined && body.canApproveHumanStages !== true) {
      throw new HttpError(400, "bad_field", "客户端令牌必须能够代过纯人工阶段。");
    }
    const token = newToken();
    const row: TokenRow = {
      id: newId("tok"),
      name,
      token_hash: hashToken(token),
      token_prefix: token.slice(0, 12),
      scope: "admin",
      can_approve_human_stages: 1,
      created_at: new Date().toISOString(),
      revoked_at: null,
    };
    opts.store.insertToken(row);
    c.header("Cache-Control", "no-store");
    return c.json({ token: presentToken(row), secret: token }, 201);
  });

  app.delete("/api/tokens/:id", (c) => {
    requireHuman(c, opts.store);
    opts.store.revokeToken(c.req.param("id"), new Date().toISOString());
    return c.json({ ok: true });
  });

  app.get("/api/connections", (c) => {
    requireHuman(c, opts.store);
    // Snapshots ride the connection list so both pages share one read and never
    // hit the host until someone explicitly fetches. Liveness stays on the view.
    const connections = opts.bridge.view().map((connection) => ({
      ...connection,
      agents: withStageBindings(opts.store, connection.id, connection.agents),
      modelCatalog: opts.store.getModelCatalog(connection.id),
    }));
    const request = c.get("requestLanguage");
    if (!request?.explicit) return c.json({ connections, suggestedUrl: SUGGESTED_DAEMON_URL });
    const relayUrls = new Map(opts.store.listConnections().filter((row) => row.transport === "relay").map((row) => [row.id, row.url]));
    return c.json({ connections: connections.map((connection) => {
      const relayUrl = relayUrls.get(connection.id);
      const error = connection.lastError?.message;
      return {
        ...connection,
        placeText: { "zh-CN": connection.place, en: relayUrl ? relayPlace(relayUrl, "en") : connection.place },
        lastError: connection.lastError ? explainedErrorBody(connection.lastError, request) : null,
        overviewText: {
          "zh-CN": error ?? connection.place,
          en: error ? englishErrorMessage(error) : relayUrl ? relayPlace(relayUrl, "en") : connection.place,
        },
      };
    }), suggestedUrl: SUGGESTED_DAEMON_URL });
  });

  app.post("/api/connections", async (c) => {
    requireHuman(c, opts.store);
    const body = await readBody(c);
    const injectFolioMcp = booleanOrUndefined(body.injectFolioMcp, "injectFolioMcp");
    const target = resolveConnectionTarget(text(body.url, "端点", 1, 8000));
    if (!target.ok) throw new HttpError(400, "bad_url", target.message, target.hint);
    const now = new Date().toISOString();
    const row = {
      id: newId("con"),
      name: text(body.name, "连接名", 1, 40),
      url: target.url,
      transport: target.transport,
      relay_security: target.transport === "relay" ? target.minimumSecurityMode : null,
      watch_enabled: 0,
      inject_folio_mcp: injectFolioMcp === false ? 0 : 1,
      server_id: target.transport === "relay" ? target.serverId : null,
      endpoint_generation: 0,
      created_at: now,
      updated_at: now,
    };
    opts.store.insertConnection(row);
    const password = chosenPassword(body, target);
    if (password) opts.secrets.set(row.id, password);
    if (target.transport === "relay") opts.secrets.setDaemonKey(row.id, target.daemonPublicKeyB64);
    return c.json({ connection: presentConnection(opts, row.id) }, 201);
  });

  app.patch("/api/connections/:id", async (c) => {
    requireHuman(c, opts.store);
    const id = c.req.param("id");
    if (!opts.store.getConnection(id)) throw new HttpError(404, "not_found", "连接不存在。");
    const body = await readBody(c);
    const injectFolioMcp = booleanOrUndefined(body.injectFolioMcp, "injectFolioMcp");
    const name = body.name === undefined ? undefined : text(body.name, "连接名", 1, 40);
    let target: Exclude<ResolvedConnection, { ok: false }> | null = null;
    if (body.url !== undefined) {
      const resolved = resolveConnectionTarget(text(body.url, "端点", 1, 8000));
      if (!resolved.ok) throw new HttpError(400, "bad_url", resolved.message, resolved.hint);
      target = resolved;
    }
    const current = opts.store.getConnection(id);
    if (!current) throw new HttpError(404, "not_found", "连接不存在。");
    const nextKey = target == null ? undefined : target.transport === "relay" ? target.daemonPublicKeyB64 : null;
    const previousKey = opts.secrets.getDaemonKey(id) ?? null;
    const keyChanged = nextKey !== undefined && nextKey !== previousKey;
    const urlChanged = target !== null && target.url !== current.url;
    const transportChanged = target !== null && target.transport !== (current.transport === "relay" ? "relay" : "direct");
    const resetServerId = urlChanged || transportChanged || keyChanged;
    if (resetServerId) {
      await opts.bridge.unwatch(id);
      opts.store.clearObservations(id);
    }
    // Re-read at commit. Two overlapping retargets must not both add 1 to the same generation.
    opts.store.transaction(() => {
      const latest = opts.store.getConnection(id);
      if (!latest) throw new HttpError(404, "not_found", "连接不存在。");
      const latestKey = opts.secrets.getDaemonKey(id) ?? null;
      const keyChangedNow = nextKey !== undefined && nextKey !== latestKey;
      const urlChangedNow = target !== null && target.url !== latest.url;
      const transportChangedNow = target !== null && target.transport !== (latest.transport === "relay" ? "relay" : "direct");
      const resetNow = urlChangedNow || transportChangedNow || keyChangedNow;
      const patch: {
        name?: string;
        url?: string;
        transport?: string;
        relay_security?: string | null;
        inject_folio_mcp?: number;
        server_id?: string | null;
        endpoint_generation?: number;
        updated_at: string;
      } = { updated_at: new Date().toISOString() };
      if (name !== undefined) patch.name = name;
      if (target) {
        patch.url = target.url;
        patch.transport = target.transport;
        patch.relay_security = target.transport === "relay" ? target.minimumSecurityMode : null;
        if (resetNow) {
          patch.server_id = target.transport === "relay" ? target.serverId : null;
          patch.endpoint_generation = latest.endpoint_generation + 1;
          opts.store.clearModelCatalog(id);
        }
      }
      if (injectFolioMcp !== undefined) patch.inject_folio_mcp = injectFolioMcp ? 1 : 0;
      opts.store.updateConnection(id, patch);
    });
    const password = target ? chosenPassword(body, target) : explicitPassword(body);
    if (password !== undefined) opts.secrets.set(id, password);
    if (nextKey !== undefined) opts.secrets.setDaemonKey(id, nextKey);
    return c.json({ connection: presentConnection(opts, id) });
  });

  app.delete("/api/connections/:id", async (c) => {
    requireHuman(c, opts.store);
    const current = opts.store.getConnection(c.req.param("id"));
    if (!current) throw new HttpError(404, "not_found", "连接不存在。");
    await opts.bridge.unwatch(current.id, false);
    opts.secrets.delete(current.id);
    opts.store.deleteConnection(current.id);
    return c.json({ ok: true });
  });

  app.post("/api/connections/:id/test", async (c) => {
    requireHuman(c, opts.store);
    if (!opts.store.getConnection(c.req.param("id"))) throw new HttpError(404, "not_found", "连接不存在。");
    const result = await opts.bridge.test(c.req.param("id"));
    if (result.ok) return c.json(result);
    return c.json({ ok: false, error: explainedErrorBody(result.error, c.get("requestLanguage") ?? LEGACY_LANGUAGE) });
  });

  app.post("/api/connections/:id/watch", async (c) => {
    requireHuman(c, opts.store);
    if (!opts.store.getConnection(c.req.param("id"))) throw new HttpError(404, "not_found", "连接不存在。");
    try {
      await opts.bridge.watch(c.req.param("id"));
    } catch (error) {
      const explained = (error as { explained?: { code: string; message: string; hint: string } }).explained;
      if (explained) throw new HttpError(502, explained.code, explained.message, explained.hint);
      throw error;
    }
    return c.json({ connection: presentConnection(opts, c.req.param("id")) });
  });

  app.post("/api/connections/:id/unwatch", async (c) => {
    requireHuman(c, opts.store);
    if (!opts.store.getConnection(c.req.param("id"))) throw new HttpError(404, "not_found", "连接不存在。");
    await opts.bridge.unwatch(c.req.param("id"));
    return c.json({ connection: presentConnection(opts, c.req.param("id")) });
  });

  app.get("/api/connections/:id/branches", async (c) => {
    requireHuman(c, opts.store);
    const id = c.req.param("id");
    if (!opts.store.getConnection(id)) throw new HttpError(404, "not_found", "连接不存在。");
    const cwd = c.req.query("cwd") ?? "";
    if (!cwd.trim()) throw new HttpError(400, "bad_field", "工作目录不能为空。");
    if (!opts.bridge.isLive(id)) throw new HttpError(409, "not_live", "宿主机当前未连接。");
    let result;
    try {
      result = await opts.bridge.getBranchSuggestions(id, cwd);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (errorCode(error) === "not_live") throw new HttpError(409, "not_live", "宿主机当前未连接。");
      if (error instanceof Error && error.message) throw new ExternalHttpError(502, "paseo_unavailable", error.message);
      throw new HttpError(502, "paseo_unavailable", "暂时读不到分支。");
    }
    if (result.error) throw new ExternalHttpError(502, "paseo_error", result.error);
    return c.json({
      branches: result.branches,
      ...(result.branchDetails !== undefined ? { branchDetails: result.branchDetails } : {}),
    });
  });

  mountWorkflowApi(app, opts, (c) => requireHuman(c, opts.store));
  mountShareApi(app, { store: opts.store, demo: opts.demo, beforeShareWrite: opts.beforeShareWrite }, (c) => requireHuman(c, opts.store));
  mountHumanEventApi(app, { store: opts.store, secrets: opts.secrets, engine: opts.engine }, (c) => requireHuman(c, opts.store));
  mountScheduleApi(app, { store: opts.store, bridge: opts.bridge }, (c, forceWriteChecks) => {
    return requireHuman(c, opts.store, forceWriteChecks === true);
  });
  mountHumanModelSwitchApi(app, { store: opts.store, secrets: () => opts.bridge.knownSecrets() }, (c) => requireHuman(c, opts.store));
  mountAgentApi(app, opts);

  if (opts.serveClient && opts.clientDir) mountClient(app, opts.clientDir);
  return app;
}

function mountClient(app: Hono<AppEnv>, clientDir: string): void {
  const root = path.resolve(clientDir);
  app.get("*", (c) => {
    const pathname = c.req.path;
    if (pathname === "/api" || pathname.startsWith("/api/") || pathname === "/health") return c.notFound();
    const file = path.resolve(root, `.${pathname === "/" ? "/index.html" : pathname}`);
    const relative = path.relative(root, file);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return c.notFound();
    if (existsSync(file) && statSync(file).isFile()) {
      return c.body(readFileSync(file), 200, { "content-type": contentType(file) });
    }
    const index = path.join(root, "index.html");
    if (!existsSync(index)) {
      const language = browserLanguage(c.req.header("Accept-Language"));
      const message = language === "zh-CN" ? "还没有构建前端。先运行 npm run build，或用 npm run dev。"
        : "The front end has not been built. Run npm run build first, or use npm run dev.";
      return c.text(message, 503, { "Content-Language": language, Vary: "Accept-Language" });
    }
    return c.html(readFileSync(index, "utf8"));
  });
}

function taskDetail(opts: DeskAppOptions, id: string) {
  const store = opts.store;
  const task = requireTask(store, id);
  const stages = store.listTaskStages(id);
  const archivedStages = store.listArchivedTaskStages(id);
  const runs = store.listStageRuns(id);
  const currentRun = runs.find((run) => run.id === task.current_run_id) ?? null;
  const currentStage = stages.find((stage) => stage.id === task.current_stage_id) ?? null;
  const artifacts = store.listArtifacts(id);
  const attachments = store.listAttachments(id);
  const evidencePack = buildEvidencePack(store, id, {
    deliveries: runs.filter((run) => run.status === "delivered" && run.delivery_summary?.trim()).length,
    artifacts: artifacts.length, attachments: attachments.length,
  });
  const secrets = opts.secrets.allValues();
  const redact = (value: string | null) => value == null ? value : redactSensitiveText(value, secrets);
  return {
    task: presentTask(task),
    costSummary: summarizeTaskCost(task, runs, [...stages, ...archivedStages], new Date()),
    stageStopReason: readStageStopReason(store, task, currentStage, currentRun, opts.secrets.allValues()),
    ...(currentRun?.timeout_escalated_at ? { paseoPermissionPending: observedPermissions(store, currentRun).length > 0 } : {}),
    closePreview: opts.engine.closePreview(task, runs),
    closedUpstreams: closedUpstreamTasks(store, id).map((source) => ({ taskId: source.id, title: source.title })),
    acceptanceAction: humanAcceptanceAction(store, task, stages, currentRun),
    evidencePack,
    acceptanceChecklist: buildChecklist(store, task, evidencePack.evidences),
    acceptanceChecklistRevision: task.acceptance_checklist_revision,
    artifacts: artifacts.map(presentArtifact),
    activity: store.listActivity(id).map((row) => {
      const activity = presentActivity(row);
      return { ...activity, body: redactSensitiveText(activity.body, secrets) };
    }),
    associations: store.listAssociations(id).map(presentAssociation),
    dispatches: store.listDispatches(id).map(presentDispatch),
    stages: stages.map(presentTaskStage),
    commentStageIds: isTaskClosed(task) ? [] : stages.filter((stage) => stage.kind === "agent" && store.latestBoundStageAgent(id, stage.id)).map((stage) => stage.id),
    archivedStages: archivedStages.map(presentTaskStage),
    runs: runs.map((row) => {
      const run = { ...presentStageRun(row), paseoWorkspaceId: row.paseo_workspace_id };
      return { ...run, error: redact(run.error), lastMessage: redact(run.lastMessage) };
    }),
    comments: store.listComments(id).map(presentComment),
    attachments: attachments.map(presentAttachment),
    links: store.listTaskLinks(id).map((row) => presentHumanTaskLink(store, row, id)),
    stageWait: (() => {
      const wait = store.activeStageWait(id);
      return wait ? presentStageWait(store, wait) : null;
    })(),
    currentWorkspace: resolveCurrentWorkspace({
      task,
      store,
      bridge: opts.bridge,
      webBaseUrl: opts.paseoWebBaseUrl,
    }),
  };
}

function presentListedTask(store: DeskStore, row: TaskRow, currentAgent: TaskCurrentAgentDto | null) {
  const stages = store.listTaskStages(row.id);
  const current = stages.find((stage) => stage.id === row.current_stage_id) ?? null;
  const currentRun = row.current_run_id ? store.getStageRun(row.current_run_id) : null;
  const links = store.listTaskLinks(row.id);
  const waitingOn = row.workflow_state === "waiting_dependencies" ? links
    .filter((link) => link.target_task_id === row.id && !isBlockSatisfied(store, link))
    .map((link) => ({
      taskId: link.source_task_id,
      title: store.getTask(link.source_task_id)?.title ?? link.source_task_id,
      unlockStageName: link.unlock_stage_id ? store.getTaskStage(link.unlock_stage_id)?.name ?? null : null,
    })) : undefined;
  return {
    ...presentTask(row),
    currentStageName: current?.name ?? null,
    currentStageKind: current?.kind ?? null,
    currentStagePosition: current ? current.position + 1 : null,
    stageCount: stages.length,
    linkCount: links.length,
    currentRunUnreconciled: isUnreconciledRun(currentRun),
    waitingOn,
    currentAgent,
  };
}

function presentConnection(opts: Pick<DeskAppOptions, "bridge" | "store">, id: string) {
  const connection = opts.bridge.viewOne(id);
  return {
    ...connection,
    agents: withStageBindings(opts.store, id, connection.agents),
    modelCatalog: opts.store.getModelCatalog(id),
  };
}

function withStageBindings(store: DeskStore, connectionId: string, agents: AgentViewDto[]): AgentViewDto[] {
  const generation = store.getConnection(connectionId)?.endpoint_generation;
  const bindings = generation === undefined ? [] : store.openStageBindings(connectionId, generation);
  const byAgent = new Map(bindings.map((binding) => [binding.agentId, {
    taskId: binding.taskId,
    taskTitle: binding.taskTitle,
    stageId: binding.stageId,
    stageName: binding.stageName,
    runId: binding.runId,
  }]));
  return agents.map((agent) => ({ ...agent, activeStageBinding: byAgent.get(agent.id) ?? null }));
}

function projectRef(store: DeskStore, value: unknown, kind: "template" | "connection"): string | null {
  if (value == null || value === "") return null;
  const id = text(value, kind === "template" ? "默认模板" : "默认连接", 1, 80);
  if (kind === "template") {
    if (!store.getWorkflowTemplate(id)) throw new HttpError(400, "bad_template", "流程模板不存在。");
    if (store.listWorkflowStages(id).length === 0) {
      throw new HttpError(400, "empty_template", "流程模板没有阶段，不能设为默认。");
    }
  }
  if (kind === "connection" && !store.getConnection(id)) throw new HttpError(400, "bad_connection", "连接不存在。");
  return id;
}

function insertArtifact(store: DeskStore, taskId: string, body: Record<string, unknown>, createdBy: string) {
  const row = {
    id: newId("art"),
    task_id: taskId,
    label: text(body.label, "产物名称", 1, 120),
    href: hrefOf(body.href),
    created_by: createdBy,
    created_at: new Date().toISOString(),
  };
  store.insertArtifact(row);
  return row;
}

function record(store: DeskStore, taskId: string, actor: Human, kind: string, body: string, at = new Date().toISOString()): void {
  store.insertActivity({
    id: newId("act"),
    task_id: taskId,
    actor_type: actor.kind,
    actor_name: actor.name,
    kind,
    body,
    created_at: at,
  });
}

function requireTask(store: DeskStore, id: string): TaskRow {
  const task = store.getTask(id);
  if (!task) throw new HttpError(404, "not_found", "任务不存在。");
  return task;
}

function parseStatus(value: unknown, via: "patch" | "accept"): TaskStatus {
  const status = text(value, "状态", 1, 40);
  if (!isTaskStatus(status)) throw new HttpError(400, "bad_status", "不认识的状态。");
  if (status === "closed") throw new HttpError(400, "bad_status", "请使用专用关闭操作。");
  if (status === "done" && via !== "accept") {
    throw new HttpError(403, "human_accept_required", "完成只能由人在待验收时点验收通过。");
  }
  return status;
}

function concurrencyOf(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 100) {
    throw new HttpError(400, "bad_concurrency", "最大并行数必须是 0 到 100 的整数。");
  }
  return value;
}

function booleanOrUndefined(value: unknown, label: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new HttpError(400, "bad_field", `${label}需要是布尔值。`);
  return value;
}

function requireHuman(c: Context, store: DeskStore, forceWriteChecks = false): Human {
  const session = requireSession(c, store);
  if (forceWriteChecks || (c.req.method !== "GET" && c.req.method !== "HEAD")) {
    assertOrigin(c);
    assertCsrf(c, session.csrf);
  }
  return { kind: "human", name: humanName(store) };
}

function requireSession(c: Context, store: DeskStore) {
  const session = readSession(c, store);
  if (!session) throw sessionRequired();
  return session;
}

function sessionRequired() {
  return new HttpError(401, "unauthorized", "需要先登录。");
}

function createSession(store: DeskStore) {
  const now = new Date();
  const session = {
    id: newId("ses"),
    csrf: newId("csrf"),
    created_at: now.toISOString(),
    expires_at: new Date(now.getTime() + SESSION_MS).toISOString(),
  };
  store.insertSession(session);
  return session;
}

function setSessionCookie(c: Context, sessionId: string): void {
  setCookie(c, COOKIE, sessionId, { httpOnly: true, sameSite: "Strict", path: "/", secure: false, maxAge: SESSION_MS / 1000 });
}

function readSession(c: Context, store: DeskStore) {
  const id = getCookie(c, COOKIE);
  if (!id) return null;
  const session = store.getSession(id);
  if (!session) return null;
  if (Date.parse(session.expires_at) < Date.now()) {
    store.deleteSession(session.id);
    return null;
  }
  return session;
}

function assertCsrf(c: Context, csrf: string): void {
  const header = c.req.header("x-desk-csrf") ?? "";
  if (!header || header !== csrf) throw new HttpError(403, "csrf", "缺少或错误的 CSRF 令牌。请刷新页面后再试。");
}

function assertOrigin(c: Context): void {
  const origin = c.req.header("origin");
  if (!origin) return;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw new HttpError(403, "origin", "来源不被接受。");
  }
  if (parsed.username || parsed.password) throw new HttpError(403, "origin", "来源不被接受。");
  const allowed = (c as Context<AppEnv>).get("allowedHosts");
  const hostHeader = requestHostname(c.req.header("host"));
  if (isExternalAllowedHost(hostHeader, allowed)) {
    if (parsed.protocol === "https:" && parsed.hostname.toLowerCase() === hostHeader && explicitPort(parsed) === "443") return;
    throw new HttpError(403, "origin", "请求来源和 Folio 不是同一个地址。");
  }
  const requestUrl = new URL(c.req.url);
  if (parsed.protocol === requestUrl.protocol && parsed.hostname.toLowerCase() === requestUrl.hostname.toLowerCase() && explicitPort(parsed) === explicitPort(requestUrl)) {
    return;
  }
  throw new HttpError(403, "origin", "请求来源和 Folio 不是同一个地址。");
}

function isExternalAllowedHost(host: string, allowed: Record<string, true> | undefined): boolean {
  if (!host || host === "127.0.0.1" || host === "localhost" || host === "::1") return false;
  return allowed?.[host] === true;
}

function explicitPort(url: URL): string {
  if (url.port) return url.port;
  if (url.protocol === "https:") return "443";
  if (url.protocol === "http:") return "80";
  return "";
}

async function readBody(c: { req: { json(): Promise<unknown> } }): Promise<Record<string, unknown>> {
  try {
    const value = await c.req.json();
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return value as Record<string, unknown>;
  } catch {
    return {};
  }
}

function text(value: unknown, label: string, min: number, max: number): string {
  if (typeof value !== "string") throw new HttpError(400, "bad_field", `${label}需要是文字。`);
  const trimmed = value.trim();
  if (trimmed.length < min) throw new HttpError(400, "bad_field", `${label}不能为空。`);
  if (trimmed.length > max) throw new HttpError(400, "bad_field", `${label}太长。`);
  return trimmed;
}

function profileName(value: unknown): string {
  if (typeof value !== "string") {
    throw new HttpError(400, "bad_field", "显示名需要是文字。", undefined, "Display name must be text.");
  }
  const issue = displayNameIssue(value);
  if (issue === "empty") throw new HttpError(400, "bad_field", "显示名不能为空。", undefined, "Display name cannot be empty.");
  if (issue === "long") throw new HttpError(400, "bad_field", "显示名太长。", undefined, "Display name is too long.");
  if (issue === "control") {
    throw new HttpError(400, "bad_field", "显示名不能包含换行或控制字符。", undefined, "Display name cannot contain line breaks or control characters.");
  }
  const name = value.trim();
  return name;
}

function optionalId(value: unknown, label: string): string | undefined {
  if (value == null) return undefined;
  return text(value, label, 1, 80);
}

function optionalTemplateId(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return text(value, "模板", 1, 80);
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("code" in error) || typeof error.code !== "string") return undefined;
  return error.code;
}

function requiredRunId(value: unknown): string | null {
  if (value === undefined) {
    throw new HttpError(400, "expected_run_required", "请传入当前运行节点 expectedRunId 以防止并发误操作。");
  }
  if (value === null || value === "" || value === "none") return null;
  return text(value, "运行", 1, 80);
}

function optionalSecret(value: unknown): string | null {
  if (value == null || value === "") return null;
  return text(value, "密码", 1, 500);
}

function explicitPassword(body: Record<string, unknown>): string | null | undefined {
  if (!Object.hasOwn(body, "password")) return undefined;
  return optionalSecret(body.password);
}

function chosenPassword(
  body: Record<string, unknown>,
  target: Exclude<ResolvedConnection, { ok: false }>,
): string | null | undefined {
  const explicit = explicitPassword(body);
  const linkPassword = target.transport === "relay" ? target.password ?? null : null;
  if (typeof explicit === "string") return explicit;
  if (linkPassword) return linkPassword;
  if (explicit === null) return null;
  return undefined;
}

function empty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function hrefOf(value: unknown): string {
  const href = text(value, "链接", 1, 2000);
  if ([...href].some((char) => char.charCodeAt(0) < 32)) throw new HttpError(400, "bad_href", "链接里不能有控制字符。");
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) && !/^https?:/i.test(href)) {
    throw new HttpError(400, "bad_href", "只接受 http(s) 链接，或本机路径。");
  }
  return href;
}

function contentType(file: string): string {
  if (file.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (file.endsWith(".css")) return "text/css; charset=utf-8";
  if (file.endsWith(".svg")) return "image/svg+xml";
  if (file.endsWith(".html")) return "text/html; charset=utf-8";
  if (file.endsWith(".woff2")) return "font/woff2";
  return "application/octet-stream";
}
