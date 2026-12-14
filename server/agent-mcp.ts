import type { Hono } from "hono";
import { COVERAGE_STATUSES, EVIDENCE_KINDS, EVIDENCE_STATUSES } from "@shared/types.js";
import type { FolioActor, FolioVariables } from "./actors.js";
import {
  approveTaskStage,
  createLink,
  createProject,
  createTaskAndMaybeStart,
  createTemplate,
  filteredTasks,
  rejectTaskStage,
  startTask,
  patchTaskForActor,
  saveTaskUpdate,
  updateProject,
  updateTemplate,
  deleteTemplate,
  type AdminOptions,
} from "./agent-admin.js";
import {
  addEvidenceForActor,
  addTaskComment,
  deliverForActor,
  linkedTaskContext,
  readStageRuns,
  readTaskComments,
  readTaskContext,
  requireTaskAccess,
} from "./agent-ops.js";
import { ingestFromBody } from "./domain/events.js";
import { buildInbox } from "./domain/inbox.js";
import { assertTaskNotClosed } from "./domain/task-closure.js";
import { migrateTaskTemplate, previewTaskTemplateMigration } from "./domain/template-migration.js";
import { migrateTemplateTasks } from "./domain/template-batch-migration.js";
import { drainTaskProjects } from "./domain/stage-slot.js";
import { presentSetupProposal, setupContext, submitSetupProposal } from "./domain/setup-proposal.js";
import { listSetupHistory, readSetupHistorySession } from "./domain/setup-history.js";
import { createOrReuseSetupTask } from "./domain/setup-task.js";
import { HttpError } from "./errors.js";
import { responseFinished } from "./response-finished.js";
import { MAX_JSON_BYTES } from "@shared/types.js";
import { readBoundedBody } from "./http-body.js";
import { presentArtifact, presentComment, presentExternalEvent, presentProject, presentTask, presentTaskLink, presentTaskStage, presentTemplate } from "./present.js";
import type { ConnectionSecrets } from "./secrets.js";
import { newId } from "./crypto.js";
import type { DeskStore } from "./db.js";
import { readSchedulingSettings, saveSchedulingSettings } from "./scheduling-settings.js";
import { assertStageRunCurrent } from "./workflow-api.js";
import {
  diagnoseModelSwitch,
  listModelSwitchEvents,
  readModelSwitchConfig,
  saveModelSwitchConfig,
} from "./model-switch.js";

const STAGE_TOOLS = [
  "get_task_context",
  "get_task_comments",
  "get_stage_runs",
  "get_linked_task",
  "add_comment",
  "add_artifact",
  "add_evidence",
  "deliver_stage",
  "wait_for_task_events",
] as const;

const ADMIN_TOOLS = [
  "get_inbox",
  "list_projects",
  "create_project",
  "update_project",
  "get_scheduling_settings",
  "update_scheduling_settings",
  "list_templates",
  "create_template",
  "update_template",
  "delete_template",
  "list_tasks",
  "create_task",
  "update_task",
  "close_task",
  "start_workflow",
  "patch_task_workflow",
  "approve_stage",
  "reject_stage",
  "reset_reject_count",
  "link_tasks",
  "list_connections",
  "ingest_external_event",
  "list_external_events",
  "list_schedules",
  "preview_task_template_migration",
  "migrate_task_template",
  "get_model_switch_config",
  "update_model_switch_config",
  "test_model_switch",
  "list_model_switch_events",
  "list_task_events",
  "cancel_stage_wait",
  "create_setup_task",
] as const;

const SETUP_TOOLS = ["get_setup_context", "list_setup_history", "read_setup_history_session", "submit_setup_proposal"] as const;

const STAGE_SET: Record<string, true> = Object.fromEntries(STAGE_TOOLS.map((name) => [name, true]));
const ADMIN_SET: Record<string, true> = Object.fromEntries(ADMIN_TOOLS.map((name) => [name, true]));
const SETUP_SET: Record<string, true> = Object.fromEntries(SETUP_TOOLS.map((name) => [name, true]));

export function mountAgentMcp<E extends { Variables: FolioVariables }>(
  app: Hono<E>,
  opts: AdminOptions & { secrets: ConnectionSecrets },
): void {
  app.post("/api/agent/v1/mcp", async (c) => {
    const actor = c.get("folioActor");
    let message: JsonRpcRequest;
    try {
      const raw = await readBoundedBody(c.req.raw, MAX_JSON_BYTES, "JSON 请求体超过大小限制。");
      message = JSON.parse(raw.length === 0 ? "" : raw.toString("utf8")) as JsonRpcRequest;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "请求体不是 JSON。" } }, 400);
    }
    if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      return c.json({ jsonrpc: "2.0", id: message?.id ?? null, error: { code: -32600, message: "非法的 JSON-RPC。" } }, 400);
    }
    if (message.id === undefined) return c.body(null, 202);
    const id = message.id ?? null;
    try {
      if (message.method === "initialize") {
        const params = asRecord(message.params);
        const requested = params?.protocolVersion;
        const protocolVersion = requested === "2025-03-26" || requested === "2024-11-05" ? requested : "2025-03-26";
        return c.json({
          jsonrpc: "2.0",
          id,
          result: { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "folio", version: "0.1.0" } },
        });
      }
      if (message.method === "ping" || message.method === "notifications/initialized") {
        return c.json({ jsonrpc: "2.0", id, result: {} });
      }
      if (message.method === "tools/list") {
        const runReject = runRejectListed(opts.store, actor);
        const runEdit = runEditTaskAllowed(opts.store, actor);
        const runSpawn = runSpawnListed(opts.store, actor);
        const runFuture = runFutureStagesAllowed(opts.store, actor);
        const runSetup = runSetupProposalAllowed(opts.store, actor);
        const names = actor.kind === "agent"
          ? [...STAGE_TOOLS, "spawn_child_tasks", ...SETUP_TOOLS, ...ADMIN_TOOLS]
          : [
              ...STAGE_TOOLS,
              ...(runSpawn ? ["spawn_child_tasks" as const] : []),
              ...(runSetup ? [...SETUP_TOOLS] : []),
              ...(runReject ? ["reject_stage" as const] : []),
              ...(runEdit ? ["update_task" as const] : []),
              ...(runFuture ? ["patch_task_workflow" as const] : []),
            ];
        const requireTaskId = actor.kind !== "run";
        return c.json({
          jsonrpc: "2.0",
          id,
          result: {
            tools: names.map((name) => toolSchema(
              name,
              requireTaskId,
              runReject && name === "reject_stage" ? "run-reject" : runEdit && name === "update_task" ? "run-edit" : "default",
            )),
          },
        });
      }
      if (message.method === "tools/call") {
        const params = asRecord(message.params);
        const name = typeof params?.name === "string" ? params.name : "";
        const args = asRecord(params?.arguments) ?? {};
        if (!name) return c.json({ jsonrpc: "2.0", id, error: { code: -32602, message: "缺少工具名。" } });
        if (name === "spawn_child_tasks" && actor.kind === "run" && !runSpawnListed(opts.store, actor)) {
          return c.json({ jsonrpc: "2.0", id, result: toolError(403, "agent_spawn_disabled", "当前阶段不允许创建子任务。") });
        }
        if (SETUP_SET[name] && actor.kind === "run" && !runSetupProposalAllowed(opts.store, actor)) {
          return c.json({ jsonrpc: "2.0", id, result: toolError(403, "setup_proposal_disabled", "当前阶段不能提交初始化方案。") });
        }
        const runRejectCall = name === "reject_stage" && actor.kind === "run";
        const runEditCall = name === "update_task" && actor.kind === "run";
        const runFutureCall = name === "patch_task_workflow" && actor.kind === "run" && runFutureStagesAllowed(opts.store, actor);
        const known = STAGE_SET[name] === true || ADMIN_SET[name] === true || SETUP_SET[name] === true || name === "spawn_child_tasks";
        const allowed = STAGE_SET[name] === true
          || (actor.kind === "agent" && (ADMIN_SET[name] === true || SETUP_SET[name] === true || name === "spawn_child_tasks"))
          || runRejectCall || runEditCall || (name === "spawn_child_tasks" && actor.kind === "run") || runFutureCall
          || (SETUP_SET[name] === true && actor.kind === "run" && runSetupProposalAllowed(opts.store, actor));
        if (!known) {
          return c.json({ jsonrpc: "2.0", id, error: { code: -32602, message: `没有这个工具：${name}` } });
        }
        if (!allowed) return c.json({ jsonrpc: "2.0", id, result: toolError(403, "forbidden", "当前令牌不能调用这个工具。") });
        const payload = await callTool(opts, actor, name, args, name === "deliver_stage" ? responseFinished(c.env) : undefined);
        return c.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } });
      }
      return c.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "方法不存在" } });
    } catch (error) {
      if (error instanceof HttpError) {
        return c.json({ jsonrpc: "2.0", id, result: toolError(error.status, error.code, error.message) });
      }
      console.error("[folio]", error instanceof Error ? error.name : "error");
      return c.json({ jsonrpc: "2.0", id, result: toolError(500, "internal", "调用失败。") });
    }
  });
}

async function callTool(opts: AdminOptions & { secrets: ConnectionSecrets }, actor: FolioActor, name: string, args: Record<string, unknown>, deliveryResponse?: Promise<boolean>): Promise<unknown> {
  if (name === "reject_stage" && actor.kind === "run") {
    taskIdOf(actor, args);
    await opts.engine.rejectByRunToken(actor, { reason: args.reason, targetStageId: args.targetStageId });
    const task = opts.store.getTask(actor.taskId);
    if (!task) throw new HttpError(404, "not_found", "任务不存在。");
    return { task: presentTask(task) };
  }
  if (name === "update_task" && actor.kind === "run") {
    taskIdOf(actor, args);
    const body = { ...args };
    delete body.taskId;
    return opts.engine.updateTaskContentByRun(actor, body);
  }
  assertToolArgs(name, args, actor.kind !== "run");
  if (name === "get_task_context") return readTaskContext(opts.store, actor, taskIdOf(actor, args), args);
  if (name === "get_task_comments") {
    return readTaskComments(opts.store, actor, taskIdOf(actor, args), {
      commentId: args.commentId,
      limit: args.limit,
      beforeId: args.beforeId,
      full: args.full,
    });
  }
  if (name === "get_stage_runs") {
    return readStageRuns(opts.store, actor, taskIdOf(actor, args), {
      runId: args.runId,
      limit: args.limit,
      beforeId: args.beforeId,
      full: args.full,
    });
  }
  if (name === "get_linked_task") {
    const linkedTaskId = text(args.linkedTaskId, "关联任务");
    return linkedTaskContext(opts.store, actor, taskIdOf(actor, args), linkedTaskId, args.mode);
  }
  if (name === "add_comment") return { comment: presentComment(addTaskComment(opts.store, actor, taskIdOf(actor, args), args.body, [...opts.secrets.allValues(), ...opts.bridge.knownSecrets()])) };
  if (name === "add_artifact") return addArtifact(opts.store, actor, taskIdOf(actor, args), args);
  if (name === "add_evidence") return addEvidenceForActor(opts.store, actor, taskIdOf(actor, args), args, opts.bridge.knownSecrets());
  if (name === "deliver_stage") return { task: presentTask(await deliverForActor(opts.store, opts.engine, actor, taskIdOf(actor, args), args, deliveryResponse)) };
  if (name === "wait_for_task_events") return opts.engine.declareStageWait(taskIdOf(actor, args), workflowActor(actor), args);
  if (name === "spawn_child_tasks") return opts.engine.spawnChildTasks(taskIdOf(actor, args), workflowActor(actor), args);
  if (name === "patch_task_workflow" && actor.kind === "run") {
    const result = patchTaskForActor(opts.store, actor, taskIdOf(actor, args), args);
    await opts.engine.drainWaitingSlots(result.task.project_id);
    return { task: presentTask(result.task), stages: result.stages.map(presentTaskStage) };
  }
  if (name === "get_setup_context" || name === "submit_setup_proposal") {
    const taskId = taskIdOf(actor, args);
    const secrets = [...opts.secrets.allValues(), ...opts.bridge.knownSecrets()];
    if (name === "get_setup_context") {
      return setupContext(opts.store, taskId, (connectionId) => {
        try {
          return opts.bridge.viewOne(connectionId).connection;
        } catch {
          return "unknown";
        }
      });
    }
    const row = submitSetupProposal(opts.store, taskId, args, {
      type: "agent",
      name: actor.name,
      stageRunId: actor.kind === "run" ? actor.stageRunId : null,
    }, secrets);
    return { setupProposal: presentSetupProposal(opts.store, row) };
  }
  if (name === "list_setup_history" || name === "read_setup_history_session") {
    const taskId = taskIdOf(actor, args);
    const secrets = [...opts.secrets.allValues(), ...opts.bridge.knownSecrets()];
    if (name === "list_setup_history") return listSetupHistory(opts.store, opts.bridge, taskId, secrets);
    return readSetupHistorySession(opts.store, opts.bridge, taskId, args, secrets);
  }
  if (actor.kind !== "agent") {
    throw new HttpError(403, "forbidden", "当前令牌不能调用这个工具。");
  }
  if (name === "get_inbox") return { items: buildInbox(opts.store) };
  if (name === "list_projects") return { projects: opts.store.listProjects().map((row) => presentProject(opts.store, row)) };
  if (name === "create_project") return { project: presentProject(opts.store, createProject(opts.store, args)) };
  if (name === "update_project") {
    const projectKey = typeof args.id === "string" && args.id.trim() ? args.id : args.projectId;
    return { project: presentProject(opts.store, await updateProject(opts, text(projectKey, "项目"), args)) };
  }
  if (name === "get_scheduling_settings") return readSchedulingSettings(opts.store);
  if (name === "update_scheduling_settings") return saveSchedulingSettings(opts.store, args, new Date().toISOString());
  if (name === "create_setup_task") {
    if (actor.kind !== "agent") throw new HttpError(403, "forbidden", "当前令牌不能调用这个工具。");
    const language = args.language === undefined || args.language === null || args.language === "" ? "zh-CN" : args.language;
    if (language !== "zh-CN" && language !== "en") throw new HttpError(400, "bad_field", "language 只能是 zh-CN 或 en。");
    const outcome = await createOrReuseSetupTask(opts.store, opts.bridge, opts.engine, { kind: "agent", name: actor.name, allowWorkflowAdmin: true }, args, language);
    return { ...outcome, task: presentTask(outcome.task) };
  }
  if (name === "list_templates") return { templates: opts.store.listWorkflowTemplates().map((row) => presentTemplate(opts.store, row)) };
  if (name === "create_template") return { template: presentTemplate(opts.store, createTemplate(opts.store, args)) };
  if (name === "update_template") {
    if ("migrateTasks" in args && typeof args.migrateTasks !== "boolean") {
      throw new HttpError(400, "bad_field", "migrateTasks 须为布尔值。", undefined, "migrateTasks must be a boolean.");
    }
    const template = presentTemplate(opts.store, updateTemplate(opts.store, text(args.id ?? args.templateId, "模板"), args));
    if (args.migrateTasks === false) return { template };
    const migration = migrateTemplateTasks(opts.store, template.id, actor);
    await drainTaskProjects(opts.engine, opts.store, migration.results.filter((item) => item.outcome === "migrated").map((item) => item.taskId));
    return { template, migration };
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
  if (name === "list_tasks") {
    return {
      tasks: filteredTasks(opts.store, {
        projectId: optional(args.projectId),
        status: optional(args.status),
        q: optional(args.q),
        priority: optional(args.priority),
      }).map(presentTask),
    };
  }
  if (name === "create_task") {
    const created = await createTaskAndMaybeStart(opts, actor, args);
    return {
      task: presentTask(created.task),
      started: created.started,
      ...(created.startError ? { startError: created.startError } : {}),
    };
  }
  if (name === "list_schedules") return { hosts: await opts.bridge.listAllSchedules(optional(args.connectionId)) };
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
    return previewTaskTemplateMigration(opts.store, taskIdOf(actor, args), args.scope);
  }
  if (name === "migrate_task_template") {
    const result = migrateTaskTemplate(opts.store, taskIdOf(actor, args), args.planToken, actor, args.scope);
    await opts.engine.drainWaitingSlots(result.task.project_id);
    return { task: presentTask(result.task), stages: result.stages.map(presentTaskStage) };
  }
  if (name === "update_task") return { task: presentTask(await saveTaskUpdate(opts, actor, taskIdOf(actor, args), args)) };
  if (name === "close_task") return opts.engine.closeTask(taskIdOf(actor, args), { kind: "agent", name: actor.name, allowWorkflowAdmin: true }, args);
  if (name === "start_workflow") return { task: presentTask(await startTask(opts, actor, taskIdOf(actor, args), args)) };
  if (name === "patch_task_workflow") {
    const result = patchTaskForActor(opts.store, actor, taskIdOf(actor, args), args);
    await opts.engine.drainWaitingSlots(result.task.project_id);
    return { task: presentTask(result.task), stages: result.stages.map(presentTaskStage) };
  }
  if (name === "approve_stage") {
    return { task: presentTask(await approveTaskStage(opts, actor, taskIdOf(actor, args), text(args.stageId, "阶段"), args)) };
  }
  if (name === "reject_stage") {
    return { task: presentTask(await rejectTaskStage(opts, actor, taskIdOf(actor, args), text(args.stageId, "阶段"), args)) };
  }
  if (name === "reset_reject_count") {
    return { task: presentTask(opts.engine.resetRejectCount(taskIdOf(actor, args), { kind: "agent", name: actor.name }, args.reason)) };
  }
  if (name === "link_tasks") {
    const row = await createLink(opts, actor, taskIdOf(actor, args), args);
    return { link: presentTaskLink(opts.store, row, row.source_task_id) };
  }
  if (name === "list_connections") return { connections: opts.bridge.view() };
  if (name === "ingest_external_event") return ingestFromBody(opts.store, opts.engine, args);
  if (name === "list_external_events") {
    const status = optional(args.status);
    if (status && status !== "processed" && status !== "deduplicated" && status !== "ignored" && status !== "error") {
      throw new HttpError(400, "bad_status", "不认识的事件状态。");
    }
    const events = opts.store.listExternalEvents({
      sourceId: optional(args.sourceId),
      status,
      limit: typeof args.limit === "number" ? args.limit : 50,
    }).map(presentExternalEvent);
    return { events };
  }
  if (name === "list_task_events") {
    const types = typeof args.types === "string" ? args.types.split(",").map((item) => item.trim()).filter(Boolean) : undefined;
    return opts.store.listTaskEvents({
      taskId: typeof args.taskId === "string" && args.taskId.trim() ? args.taskId.trim() : undefined,
      types,
      afterSeq: typeof args.afterSeq === "number" && Number.isInteger(args.afterSeq) && args.afterSeq >= 0 ? args.afterSeq : 0,
      limit: typeof args.limit === "number" && Number.isInteger(args.limit) ? Math.min(200, Math.max(1, args.limit)) : 50,
    });
  }
  if (name === "cancel_stage_wait") {
    const expected = args.expectedRunId;
    return opts.engine.cancelStageWait(text(args.taskId, "任务"), workflowActor(actor), typeof expected === "string" || expected === null ? expected : undefined);
  }
  throw new HttpError(403, "forbidden", "当前令牌不能调用这个工具。");
}

function workflowActor(actor: FolioActor) {
  if (actor.kind === "run") return { kind: "agent" as const, name: actor.name, stageRunId: actor.stageRunId, tokenId: actor.tokenId };
  return { kind: "agent" as const, name: actor.name, allowWorkflowAdmin: true, tokenId: actor.tokenId };
}

function runSpawnListed(store: DeskStore, actor: FolioActor): boolean {
  if (actor.kind !== "run") return false;
  const run = store.getStageRun(actor.stageRunId);
  const stage = run ? store.getTaskStage(run.task_stage_id) : null;
  return stage?.allow_agent_spawn_tasks === 1 && stage.task_id === actor.taskId;
}

function addArtifact(store: DeskStore, actor: FolioActor, taskId: string, body: Record<string, unknown>) {
  return store.transaction(() => {
    const task = requireTaskAccess(store, taskId, actor);
    if (actor.kind === "run") assertStageRunCurrent(store, task.id, actor.stageRunId, actor.tokenId);
    assertTaskNotClosed(task);
    const row = {
      id: newId("art"),
      task_id: task.id,
      label: text(body.label, "产物名称"),
      href: hrefOf(body.href),
      created_by: actor.name,
      created_at: new Date().toISOString(),
    };
    store.insertArtifact(row);
    return { artifact: presentArtifact(row) };
  });
}

function taskIdOf(actor: FolioActor, args: Record<string, unknown>): string {
  const requested = args.taskId;
  if (actor.kind === "run") {
    if (requested === undefined || requested === null || requested === "") return actor.taskId;
    if (typeof requested !== "string" || requested.trim() !== actor.taskId) {
      throw new HttpError(403, "forbidden", "阶段令牌只能访问自己的任务。");
    }
    return actor.taskId;
  }
  return text(requested, "任务");
}

function runRejectListed(store: DeskStore, actor: FolioActor): boolean {
  if (actor.kind !== "run") return false;
  const task = store.getTask(actor.taskId);
  const run = store.getStageRun(actor.stageRunId);
  if (!task || !run || run.task_id !== task.id || task.current_run_id !== run.id) return false;
  const open = run.status === "starting" || run.status === "running" || run.status === "waiting_human" || run.status === "waiting_timer" || run.status === "awaiting_delivery";
  if (!open) return false;
  const stage = store.getTaskStage(run.task_stage_id);
  if (!stage) return false;
  return store.listTaskStages(task.id).some((item) => item.position < stage.position);
}

function runEditTaskAllowed(store: DeskStore, actor: FolioActor): boolean {
  if (actor.kind !== "run") return false;
  const task = store.getTask(actor.taskId);
  const run = store.getStageRun(actor.stageRunId);
  if (!task || !run || run.task_id !== task.id || task.current_run_id !== run.id) return false;
  const open = run.status === "starting" || run.status === "running" || run.status === "waiting_human" || run.status === "waiting_timer" || run.status === "awaiting_delivery";
  if (!open) return false;
  if (task.status === "done" || task.workflow_state === "completed") return false;
  const stage = store.getTaskStage(run.task_stage_id);
  return Boolean(stage && stage.task_id === task.id && stage.allow_agent_edit_task === 1);
}

function runFutureStagesAllowed(store: DeskStore, actor: FolioActor): boolean {
  if (actor.kind !== "run") return false;
  const task = store.getTask(actor.taskId);
  const run = store.getStageRun(actor.stageRunId);
  if (!task || !run || run.task_id !== task.id || task.current_run_id !== run.id) return false;
  const open = run.status === "starting" || run.status === "running" || run.status === "waiting_human" || run.status === "waiting_timer" || run.status === "awaiting_delivery";
  if (!open) return false;
  const stage = store.getTaskStage(run.task_stage_id);
  return Boolean(stage && stage.task_id === task.id && stage.allow_agent_edit_future_stages === 1);
}

function runSetupProposalAllowed(store: DeskStore, actor: FolioActor): boolean {
  if (actor.kind !== "run") return false;
  const task = store.getTask(actor.taskId);
  const run = store.getStageRun(actor.stageRunId);
  if (!task || !run || run.task_id !== task.id || task.current_run_id !== run.id) return false;
  const open = run.status === "starting" || run.status === "running" || run.status === "waiting_human" || run.status === "waiting_timer" || run.status === "awaiting_delivery";
  if (!open) return false;
  const stage = store.getTaskStage(run.task_stage_id);
  return Boolean(stage && stage.task_id === task.id && stage.allow_agent_submit_setup_proposal === 1);
}

type ToolSchema = {
  type: "object";
  properties: Record<string, JsonField>;
  required?: string[];
};

type JsonField = {
  type: string | string[];
  description: string;
  enum?: string[];
  items?: JsonField;
  properties?: Record<string, JsonField>;
  required?: string[];
};

const STAGE_ITEM: JsonField = {
  type: "object",
  description: "流程阶段",
  properties: {
    id: { type: "string", description: "阶段 id。更新既有模板时传原 id 可原地保留该阶段；省略表示新增，创建模板时忽略" },
    name: { type: "string", description: "阶段名" },
    kind: { type: "string", description: "agent、human_only 或 delay" },
    promptTemplate: { type: "string", description: "阶段提示词" },
    provider: { type: "string", description: "provider/model，也可改用 modelCandidates" },
    modelCandidates: {
      type: "array",
      description: "模型候选",
      items: {
        type: "object",
        description: "候选模型",
        properties: {
          provider: { type: "string", description: "provider/model，必填" },
          modeId: { type: "string", description: "模式，可省略" },
          thinkingOptionId: { type: "string", description: "思考档，可省略" },
        },
        required: ["provider"],
      },
    },
    connectionId: { type: "string", description: "Paseo 连接，可省略则用项目默认" },
    cwd: { type: "string", description: "工作目录，可省略则用项目默认" },
    isolateWorkspace: { type: "boolean", description: "是否隔离工作区" },
    autoAdvance: { type: "boolean", description: "交付后是否自动进入下一阶段" },
    defaultRejectPosition: { type: "number", description: "省略目标时打回的阶段 position，必须更早" },
    allowAgentEditTask: { type: "boolean", description: "是否允许阶段 Agent 编辑任务需求正文，默认 false" },
    allowAgentSpawnTasks: { type: "boolean", description: "是否允许阶段 Agent 创建子任务，仅代理阶段可用，默认 false" },
    allowAgentEditFutureStages: { type: "boolean", description: "是否允许阶段 Agent 调整后续未开始阶段。仅 agent 阶段可开启，默认 false" },
    allowAgentSubmitSetupProposal: { type: "boolean", description: "是否允许阶段 Agent 提交初始化方案。仅 agent 阶段可开启，默认 false。初始化方案里的新流程不能开启" },
    delaySeconds: { type: "number", description: "相对等待秒数" },
    waitUntil: { type: "string", description: "绝对等待时间，ISO-8601" },
    waitUntilTime: { type: "string", description: "每日时刻 HH:mm" },
    waitTimezone: { type: "string", description: "IANA 时区，默认 Asia/Shanghai" },
    timeoutSeconds: { type: ["number", "null"], description: "Agent 阶段超时升级阈值，60 到 2592000 的整数秒；省略或 null 表示不启用" },
    timeoutEscalation: { type: ["string", "null"], description: "超时升级提醒方式：inbox 或 inbox_and_notify；配置阈值后省略默认 inbox，null 表示不配置" },
    maxConcurrency: { type: ["number", "null"], description: "代理阶段并发上限，1 到 100 的整数。省略或 null 表示不限制。只填 concurrencyKey 时同一时间默认只跑 1 个。非代理阶段不能填写" },
    concurrencyKey: { type: ["string", "null"], description: "同项目共享并发键，去首尾空白后 1 到 80 个字符，不能含控制字符。省略、空白或 null 表示不共享。非代理阶段不能填写" },
  },
};

const TASK_CARD_FIELD = "面向人类阅读，用简洁人话写清背景、目标、边界与可见验收结果；代码路径、行号、内部 ID、原始日志和测试夹具细节写入 add_comment。";
const TASK_CARD_TOOL = "任务说明与验收标准面向人类阅读，用简洁人话写清背景、目标、边界与可见验收结果；代码定位、日志证据、技术方案与实现细节写入 add_comment。";
const COMMENT_DETAIL = "用于记录代码定位、日志证据、技术方案与实现细节。";

const TOOL_SCHEMAS: Record<string, { description: string; inputSchema: ToolSchema }> = {
  get_task_context: schema("读取任务上下文。省略 mode 返回不超过 48 KiB 的默认视图，含省略与续读信息。mode=stage 精简首读，含阶段指示和本轮交接；mode=full 返回未收缩视图，历史仍为最近 20 条、每段最多 200 UTF-16 单元的预览。阶段令牌可以省略 taskId。", {
    taskId: field("string", "任务 id"),
    mode: { type: "string", enum: ["stage", "full"], description: "省略为有界默认视图；stage 精简首读；full 未收缩视图" },
    runId: field("string", "首读运行 id，默认当前运行；阶段令牌只能指定自身运行"),
  }),
  get_setup_context: schema("读取初始化方案所需的宿主机、已有项目、已有流程和当前方案。不含密码、配对密钥或凭据地址。阶段令牌仅在开启提交权限时可用，可以省略 taskId。", {
    taskId: field("string", "任务 id。阶段令牌可省略，传入则必须是本任务"),
  }),
  submit_setup_proposal: schema("提交初始化方案草稿，供负责人在网页上确认后创建。不会创建项目或流程。templateKey 与 existingTemplateId 不能同时传入，运行时校验。阶段令牌仅在开启提交权限时可用。", {
    taskId: field("string", "任务 id。阶段令牌可省略，传入则必须是本任务"),
    summary: field("string", "方案说明，0 到 2000 字"),
    templates: field("array", "建议新建的流程，0 到 30 项。与 projects 合计至少 1 项", { items: field("object", "流程项") }),
    projects: field("array", "建议导入的项目，0 到 50 项。与 templates 合计至少 1 项", { items: field("object", "项目项") }),
  }),
  get_task_comments: schema("按 id 读取评论原文，或分页读取更早的评论。阶段令牌可以省略 taskId。", {
    taskId: field("string", "任务 id"),
    commentId: field("string", "评论 id。传入时返回该条完整原文"),
    limit: field("number", "列表条数，1 到 100，默认 20"),
    beforeId: field("string", "只返回这条评论之前的更早评论"),
    full: field("boolean", "列表是否返回完整原文，默认 false"),
  }),
  get_stage_runs: schema("按 id 读取阶段运行原文，或分页读取更早的运行。阶段令牌可以省略 taskId。", {
    taskId: field("string", "任务 id"),
    runId: field("string", "阶段运行 id。传入时返回该条完整原文"),
    limit: field("number", "列表条数，1 到 100，默认 20"),
    beforeId: field("string", "只返回这次运行之前的更早运行"),
    full: field("boolean", "列表是否返回完整原文，默认 false"),
  }),
  get_linked_task: schema("读取一跳关联任务，不展开二跳。省略 mode 为有界视图；mode=full 为未收缩的一跳视图。", {
    taskId: field("string", "当前任务 id"), linkedTaskId: field("string", "关联任务 id"),
    mode: { type: "string", enum: ["full"], description: "full 未收缩的一跳视图" },
  }, ["linkedTaskId"]),
  add_comment: schema(`给任务追加评论。${COMMENT_DETAIL}`, { taskId: field("string", "任务 id"), body: field("string", `评论正文。${COMMENT_DETAIL}`) }, ["body"]),
  add_artifact: schema("给任务加一条外链产物。", { taskId: field("string", "任务 id"), label: field("string", "名称"), href: field("string", "http(s) 链接或本机路径") }, ["label", "href"]),
  add_evidence: schema("追加结构化验收证据。阶段令牌自动绑定自己的运行；此工具不会勾选验收项。", {
    taskId: field("string", "任务 id，阶段令牌可省略"),
    stageRunId: field("string", "本任务的运行 id，管理令牌可选"),
    kind: { type: "string", enum: [...EVIDENCE_KINDS], description: "证据类别" },
    title: field("string", "标题，1–160 字符"),
    status: { type: "string", enum: [...EVIDENCE_STATUSES], description: "证据状态，默认 info" },
    summary: field("string", "摘要，最多 4000 字符"),
    command: field("string", "实际验证命令，最多 500 字符"),
    commitSha: field("string", "提交 SHA 或 ref，最多 80 字符"),
    filesChanged: { type: "array", items: field("string", "变更文件路径，最多 300 字符"), description: "最多 50 项" },
    criteriaRefs: { type: "array", description: "最多 30 项；按 index 或 itemKey 指定验收项", items: {
      type: "object", description: "验收项覆盖参考", required: ["status"], properties: {
        index: field("number", "从 1 开始的验收项序号"), itemKey: field("string", "稳定验收项键"),
        status: { type: "string", enum: [...COVERAGE_STATUSES], description: "覆盖状态" },
        note: field("string", "补充说明，最多 400 字符"),
      },
    } },
    artifactIds: { type: "array", items: field("string", "本任务产物 id"), description: "最多 20 项" },
    attachmentIds: { type: "array", items: field("string", "本任务附件 id"), description: "最多 20 项" },
  }, ["kind", "title"]),
  deliver_stage: schema("声明本阶段交付。末段允许自动完成时由流程引擎结单；不会把纯人工阶段标成完成，除非令牌被授权。", { taskId: field("string", "任务 id"), stageRunId: field("string", "阶段运行 id"), summary: field("string", "交付摘要") }),
  wait_for_task_events: schema("暂停当前代理阶段，直到列出的任务事件全部发生。不会把当前阶段标成已交付，也不会远程停止 Paseo。", {
    taskId: field("string", "任务 id，阶段令牌可省略"),
    expectedRunId: field("string", "当前运行 id。人和管理令牌必填"),
    reason: field("string", "等待说明，最多 2000 字"),
    conditions: field("array", "1 到 20 条等待条件，全部满足后继续当前阶段", {
      items: {
        type: "object",
        description: "一条等待条件",
        properties: {
          targetTaskId: { type: "string", description: "目标任务 id" },
          targetStageId: { type: "string", description: "目标阶段 id。stage.delivered 和 stage.entered 必填" },
          eventType: { type: "string", description: "stage.delivered、stage.entered、stage.rejected、task.done 或 task.closed" },
        },
        required: ["targetTaskId", "eventType"],
      },
    }),
  }, ["conditions"]),
  spawn_child_tasks: schema("在当前项目创建子任务。阶段令牌仅在阶段允许时可用。waitForCompletion 为 true 时，子任务完成后才放行父任务的下一阶段。", {
    taskId: field("string", "父任务 id，阶段令牌可省略"),
    autoStart: field("boolean", "是否立即启动子任务，默认 true"),
    tasks: field("array", "1 到 20 个子任务", {
      items: {
        type: "object",
        description: "子任务",
        properties: {
          title: { type: "string", description: "标题" },
          description: { type: "string", description: "说明" },
          templateId: { type: "string", description: "流程模板，省略则用项目默认模板" },
          waitForCompletion: { type: "boolean", description: "是否等待子任务完成，默认 true" },
          projectId: { type: "string", description: "必须等于父任务项目，或不传" },
        },
        required: ["title"],
      },
    }),
  }, ["tasks"]),
  list_task_events: schema("按序号增量读取任务事件。仅 admin。", {
    taskId: field("string", "只看这个任务，可省略"),
    types: field("string", "逗号分隔的事件类型，可省略"),
    afterSeq: field("number", "只返回更大的序号，默认 0"),
    limit: field("number", "1 到 200，默认 50"),
  }),
  cancel_stage_wait: schema("取消阶段等待并继续当前阶段。仅 admin。", {
    taskId: field("string", "任务 id"),
    expectedRunId: field(["string", "null"], "当前运行 id；等待中为 null"),
  }, ["taskId", "expectedRunId"]),
  get_inbox: schema("读取收件箱。仅 admin。", {}),
  list_projects: schema("列出项目。仅 admin。", {}),
  get_scheduling_settings: schema("读取全站调度规则。仅 admin。", {}),
  update_scheduling_settings: schema("更新全站调度规则。仅 admin。version 必须等于当前版本，过期返回 409。", {
    schedulingPolicy: { type: "string", enum: ["continue_current", "earlier_first"], description: "continue_current 为当前任务优先续跑；earlier_first 为先提交的任务优先。" },
    version: field("number", "当前版本，非负整数"),
  }, ["schedulingPolicy", "version"]),
  create_project: schema("创建项目。仅 admin。", { name: field("string", "项目名"), summary: field("string", "简介"), defaultTemplateId: field("string", "默认模板"), defaultConnectionId: field("string", "默认连接"), defaultCwd: field("string", "默认工作目录"), worktreeBase: field(["string", "null"], "worktree 基线分支。省略表示不指定；空字符串或 null 表示不指定。原样保存，不校验 ref 是否存在"), worktreeEnabled: field("boolean", "是否默认启用 worktree。省略为 true。关闭不清空已保存的基线"), maxConcurrency: field("number", "并发上限") }, ["name"]),
  update_project: schema("更新项目。仅 admin。id 与 projectId 至少填一个，运行时校验。", {
    id: field("string", "项目 id"),
    projectId: field("string", "项目 id，与 id 同义"),
    name: field("string", "项目名"),
    summary: field("string", "简介"),
    defaultTemplateId: field("string", "默认模板，空字符串表示清除"),
    defaultConnectionId: field("string", "默认连接，空字符串表示清除"),
    defaultCwd: field("string", "默认工作目录"),
    worktreeBase: field(["string", "null"], "worktree 基线分支。省略表示不改；空字符串或 null 表示不指定。原样保存，不校验 ref 是否存在"),
    worktreeEnabled: field("boolean", "是否默认启用 worktree。省略表示不改。关闭不清空已保存的基线"),
    maxConcurrency: field("number", "并发上限，0 表示不限制"),
    expectedMaxConcurrency: field("number", "上次看到的并发上限。要改并发上限时传入，与当前值不一致则返回 409，避免静默覆盖。"),
  }),
  list_templates: schema("列出流程模板。仅 admin。", {}),
  create_template: schema("创建流程模板。仅 admin。", { name: field("string", "模板名"), description: field("string", "说明"), maxRejects: field("number", "任务共享的打回提示阈值，整数 1 到 20，默认 3，硬上限为其两倍"), rejectLimitPrompt: field(["string", "null"], "超限引导提示词，去除首尾空白后不超过 4000 字符，留空或 null 使用内置英文引导"), catalogConnectionId: field("string", "模型目录宿主机连接 id，只决定模板编辑页从哪台宿主机拉模型目录，不影响运行时连接；不接受 null"), stages: field("array", "阶段列表", { items: STAGE_ITEM }), archiveAgentOnStageDeliver: field("boolean", "阶段交付后归档 Agent，默认关闭"), archiveWorkspaceOnWorkflowComplete: field("boolean", "流程完成或直接关闭后归档专属 Workspace，默认关闭；两项同开时仅正常完成须先确认末段 Agent 归档"), reuseStageAgent: field("boolean", "优先复用同阶段 Agent，默认关闭") }, ["name", "stages"]),
  update_template: schema("更新流程模板。仅 admin。id 与 templateId 至少填一个，运行时校验。省略 migrateTasks 或传 true 时，保存后迁移仍绑定该模板且未关闭、未完成的任务；传 false 则只改模板，仅影响之后绑定的新任务。", {
    id: field("string", "模板 id"), templateId: field("string", "模板 id，与 id 同义"), name: field("string", "模板名"), description: field("string", "说明"),
    maxRejects: field("number", "任务共享的打回提示阈值，整数 1 到 20，硬上限为其两倍。migrateTasks 为 false 时仅影响新任务；省略或为 true 时随迁移写入仍绑定的任务"),
    rejectLimitPrompt: field(["string", "null"], "超限引导提示词，去除首尾空白后不超过 4000 字符；省略保留，空白或 null 恢复内置英文引导。migrateTasks 为 false 时仅影响新任务；省略或为 true 时随迁移写入仍绑定的任务"),
    catalogConnectionId: field("string", "模型目录宿主机连接 id，只决定模板编辑页从哪台宿主机拉模型目录，不影响运行时连接；不接受 null"),
    stages: field("array", "阶段列表", { items: STAGE_ITEM }),
    archiveAgentOnStageDeliver: field("boolean", "阶段交付后归档 Agent，省略不变"),
    archiveWorkspaceOnWorkflowComplete: field("boolean", "流程完成或直接关闭后归档专属 Workspace，省略不变；两项同开时仅正常完成须先确认末段 Agent 归档"),
    reuseStageAgent: field("boolean", "优先复用同阶段 Agent，省略不变"),
    migrateTasks: field("boolean", "保存后是否迁移仍绑定该模板、未关闭且未完成的任务。省略默认 true"),
  }),
  delete_template: schema("删除流程模板。仅 admin。id 与 templateId 至少填一个，运行时校验。", {
    id: field("string", "模板 id"),
    templateId: field("string", "模板 id，与 id 同义"),
  }),
  list_tasks: schema("按条件列出任务。仅 admin。", {
    projectId: field("string", "项目"),
    status: field("string", "状态"),
    q: field("string", "搜索"),
    priority: field("string", "任务优先级筛选：urgent、high、medium、low 或 none。省略或空字符串表示全部"),
  }),
  create_task: schema(`创建任务。仅 admin。流程快照在启动时绑定。${TASK_CARD_TOOL}`, {
    projectId: field("string", "项目。省略、null 或空白时归入默认项目（初始名 folio-task）；显式传入不存在的项目会拒绝"),
    title: field("string", "标题"),
    description: field("string", `说明，0 到 20000 字。${TASK_CARD_FIELD}`),
    ownerName: field("string", "负责人"),
    templateId: field(["string", "null"], "拟用模板 id。省略或留空时，启动时跟随项目默认"),
    acceptanceCriteria: field("string", `验收标准，0 到 4000 字。${TASK_CARD_FIELD}`),
    nextAction: field("string", "下一步，0 到 500 字"),
    autoStart: field("boolean", "为 true 时立即尝试绑定和启动流程；没有模板则 started 为 false"),
    stages: field("array", "启动时的自定义阶段。与非空 templateId、stagePatches 互斥。仅 autoStart 为 true 时有效", { items: STAGE_ITEM }),
    stagePatches: field("array", "启动时按模板阶段 id 打的补丁。与 stages 互斥；空列表等于不传", { items: field("object", "流程补丁") }),
    reason: field("string", "定制原因，1 到 4000 字，可省略"),
    maxRejects: field("number", "仅自定义 stages 启动时可带的打回提示阈值"),
    rejectLimitPrompt: field("string", "仅自定义 stages 启动时可带的超限引导提示词"),
    archiveAgentOnStageDeliver: field("boolean", "仅自定义 stages 启动时可带"),
    archiveWorkspaceOnWorkflowComplete: field("boolean", "仅自定义 stages 启动时可带"),
    reuseStageAgent: field("boolean", "仅自定义 stages 启动时可带"),
    worktreeEnabled: field(["boolean", "null"], "任务 worktree 开关。省略或 null 跟随项目；true 强制启用；false 强制不启用。启动后锁定"),
    worktreeBase: field(["string", "null"], "任务 worktree 基线。省略或 null 跟随项目当前基线；1 到 200 字符原样保存，不校验 ref"),
    priority: field("string", "任务优先级：urgent、high、medium、low 或 none。省略为 none"),
  }, ["title"]),
  update_task: schema(`更新任务。仅 admin。${TASK_CARD_TOOL}`, {
    taskId: field("string", "任务 id"),
    templateId: field(["string", "null"], "仅未绑定的待启动任务可修改。留空时，启动时跟随项目默认"),
    title: field("string", "标题"),
    description: field("string", `说明，0 到 20000 字。${TASK_CARD_FIELD}`),
    projectId: field("string", "所属项目"),
    status: field("string", "状态"),
    ownerName: field("string", "负责人"),
    reviewerName: field("string", "验收人"),
    nextAction: field("string", "下一步"),
    acceptanceCriteria: field("string", `验收标准，0 到 4000 字。${TASK_CARD_FIELD}`),
    worktreeEnabled: field(["boolean", "null"], "仅未绑定且未启动的任务可改。null 跟随项目"),
    worktreeBase: field(["string", "null"], "仅未绑定且未启动的任务可改。空字符串或 null 跟随项目当前基线"),
    priority: field("string", "任务优先级：urgent、high、medium、low 或 none"),
  }, ["taskId"]),
  start_workflow: schema("绑定并启动任务流程。仅 admin。可传自定义 stages，或 templateId 加 stagePatches。", {
    taskId: field("string", "任务 id"),
    templateId: field("string", "可覆盖未绑定任务的模板偏好与项目默认"),
    stages: field("array", "自定义阶段。与非空 templateId、stagePatches 互斥", { items: STAGE_ITEM }),
    stagePatches: field("array", "按模板阶段 id 打补丁。与 stages 互斥；空列表等于不传", { items: field("object", "流程补丁") }),
    reason: field("string", "定制原因，1 到 4000 字，可省略"),
    maxRejects: field("number", "仅自定义 stages 可带"),
    rejectLimitPrompt: field("string", "仅自定义 stages 可带"),
    archiveAgentOnStageDeliver: field("boolean", "仅自定义 stages 可带"),
    archiveWorkspaceOnWorkflowComplete: field("boolean", "仅自定义 stages 可带"),
    reuseStageAgent: field("boolean", "仅自定义 stages 可带"),
    worktreeEnabled: field(["boolean", "null"], "启动时覆盖任务偏好。省略沿用偏好或项目默认；null 清除覆盖并按项目当前开关固化"),
    worktreeBase: field(["string", "null"], "启动时覆盖任务基线。省略保持原值；空字符串或 null 回到跟随项目当前基线"),
  }, ["taskId"]),
  patch_task_workflow: schema("修改已绑定任务的后续流程或模型。admin 遵守流程补丁硬约束；开启权限的阶段令牌只能改当前阶段之后尚未开始的阶段。成功后脱离模板同步，不触碰正在运行的会话。update_stage 和 insert_stage 的代理阶段还可改 maxConcurrency（1 到 100 或 null）与 concurrencyKey（共享并发键或 null）。", {
    taskId: field("string", "任务 id。阶段令牌可省略，传入则必须是本任务"),
    ops: field("array", "1 到 60 条补丁：update_stage、insert_stage、remove_stage、reorder_stages、update_policy", { items: field("object", "流程补丁") }),
    reason: field("string", "原因，去首尾空白后 1 到 4000 字"),
    expectedStageId: field(["string", "null"], "当前阶段 id。没有当前阶段时传 null，不能省略"),
    expectedRunId: field(["string", "null"], "当前运行 id。没有运行时传 null，不能省略"),
  }, ["ops", "reason", "expectedStageId", "expectedRunId"]),
  close_task: schema("关闭不再需要做的任务，保留历史而不标记完成。若开启 Workspace 自动归档，关闭后按完成时相同规则异步归档合规的专属 Workspace，可能一并收起 Agent 与终端；结果见任务活动记录。仅 admin。", {
    taskId: field("string", "任务 id"), reason: field("string", "关闭原因，去首尾空白后 1–4000 字符"),
    expectedRunId: field(["string", "null"], "有流程任务必传当前运行 id，无运行时传 null"),
  }, ["taskId", "reason"]),
  approve_stage: schema("通过当前阶段。纯人工阶段需要令牌授权。", { taskId: field("string", "任务 id"), stageId: field("string", "阶段 id"), summary: field("string", "摘要"), expectedRunId: field(["string", "null"], "当前运行 id。无运行时传 null，不能省略") }, ["taskId", "stageId", "expectedRunId"]),
  reject_stage: schema("打回阶段。仅 admin。", { taskId: field("string", "任务 id"), stageId: field("string", "当前阶段 id"), targetStageId: field("string", "打回目标"), reason: field("string", "原因"), expectedRunId: field(["string", "null"], "当前运行 id。无运行时传 null，不能省略") }, ["taskId", "stageId", "reason", "expectedRunId"]),
  reset_reject_count: schema("清零任务打回次数，不会恢复已挂起的流程。仅 admin。", { taskId: field("string", "任务 id"), reason: field("string", "重置原因（选填）") }, ["taskId"]),
  link_tasks: schema("关联两张任务。仅 admin。", { taskId: field("string", "源任务"), targetTaskId: field("string", "目标任务"), relation: field("string", "relates_to、blocks 或 parent_of"), unlockStageId: field("string", "解锁阶段") }, ["taskId", "targetTaskId", "relation"]),
  list_connections: schema("列出 Paseo 连接，不包含密码。仅 admin。", {}),
  list_schedules: schema("只读列出各宿主机上的 Paseo 定时任务，响应已脱敏。仅 admin。没有创建、修改、暂停、恢复、删除或立即运行。", {
    connectionId: field("string", "只看这一台宿主机，可省略"),
  }),
  ingest_external_event: schema("投递一条标准化外部事件。仅 admin。", { sourceId: field("string", "事件源"), sourceType: field("string", "来源类型"), externalKey: field("string", "外部键"), deliveryId: field("string", "投递号"), eventType: field("string", "事件类型"), title: field("string", "标题"), body: field("string", "正文"), projectId: field("string", "项目"), templateId: field("string", "模板"), autoStart: field("boolean", "是否自动启动"), priority: field("string", "优先级") }, ["externalKey", "eventType", "title"]),
  list_external_events: schema("查看最近的外部事件。仅 admin。", { sourceId: field("string", "事件源"), status: field("string", "状态"), limit: field("number", "条数") }),
  preview_task_template_migration: schema("只读预览统一 Workflow Patch 迁移、阶段差异与跳过原因。仅 admin。不要传 scope。", {
    taskId: field("string", "任务 id"),
  }, ["taskId"]),
  get_model_switch_config: schema("读取自动切模型配置。仅 admin。", {}),
  update_model_switch_config: schema("更新自动切模型配置。仅 admin。version 必须等于当前版本，过期返回 409。", {
    version: field("number", "当前配置版本，非负整数"),
    enabled: field("boolean", "总开关"),
    targetResolutionOrder: { type: "string", enum: ["mapping_first", "stage_first"], description: "目标解析顺序" },
    sameProviderMode: { type: "string", enum: ["in_place_then_respawn", "in_place_only", "respawn_only"], description: "同提供方切换方式" },
    maxSwitchesPerRun: field("number", "单次运行最大切换次数，1 到 20"),
    cooldownSeconds: field("number", "冷却秒数，0 到 86400"),
    rules: field("array", "故障识别规则，内置规则不可删除", { items: { type: "object", description: "规则", properties: {
      id: field("string", "规则 id，自定义规则可省略"),
      name: field("string", "名称，1 到 80 字符"),
      category: { type: "string", enum: ["rate_limit", "balance_exhausted", "quota_exhausted", "overloaded", "custom"], description: "类别" },
      enabled: field("boolean", "是否启用"),
      builtin: field("boolean", "是否内置"),
      matchType: { type: "string", enum: ["keyword", "regex"], description: "匹配方式" },
      pattern: field("string", "匹配文本，1 到 500 字符"),
      providerScope: field(["string", "null"], "提供方前缀或精确 provider/model，空为全部"),
    } } }),
    mappings: field("array", "来源映射", { items: { type: "object", description: "映射", properties: {
      id: field("string", "映射 id，可省略"),
      enabled: field("boolean", "是否启用"),
      sourcePattern: field("string", "精确 provider/model，或前缀通配 provider/*"),
      targets: field("array", "1 到 16 个目标", { items: { type: "object", description: "候选模型", properties: {
        provider: field("string", "provider/model"),
        modeId: field(["string", "null"], "模式，可省略"),
        thinkingOptionId: field(["string", "null"], "思考档，可省略"),
      } } }),
    } } }),
    globalFallbackChain: field("array", "全局兜底链，0 到 16 个", { items: { type: "object", description: "候选模型", properties: {
      provider: field("string", "provider/model"),
      modeId: field(["string", "null"], "模式，可省略"),
      thinkingOptionId: field(["string", "null"], "思考档，可省略"),
    } } }),
  }, ["version", "enabled", "targetResolutionOrder", "sameProviderMode", "maxSwitchesPerRun", "cooldownSeconds", "rules", "mappings", "globalFallbackChain"]),
  test_model_switch: schema("只读诊断自动切模型。不写库、不调用远端。仅 admin。", {
    errorText: field("string", "报错原文"),
    provider: field("string", "当前 provider/model"),
    modeId: field(["string", "null"], "模式，可省略"),
    thinkingOptionId: field(["string", "null"], "思考档，可省略"),
    stageCandidates: field("array", "阶段候选，可省略", { items: { type: "object", description: "候选模型", properties: {
      provider: field("string", "provider/model"),
      modeId: field(["string", "null"], "模式，可省略"),
      thinkingOptionId: field(["string", "null"], "思考档，可省略"),
    } } }),
    candidateIndex: field("number", "当前阶段候选下标，默认 0"),
    switchesUsed: field("number", "已发生的切换次数，默认 0"),
    draft: field("object", "未保存配置草稿，省略则用已保存配置"),
  }, ["errorText", "provider"]),
  list_model_switch_events: schema("列出自动切模型审计记录。仅 admin。", {
    outcome: { type: "string", enum: ["switched", "skipped", "failed"], description: "结局筛选，可省略" },
    taskId: field("string", "任务 id，可省略"),
    limit: field("number", "条数，1 到 100，默认 50"),
  }),
  migrate_task_template: schema("按预览令牌确认统一 Patch 迁移。仅 admin。预览过期或不可迁移时拒绝，不修改数据。不要传 scope。", {
    taskId: field("string", "任务 id"), planToken: field("string", "预览返回的 planToken"),
  }, ["taskId", "planToken"]),
  list_setup_history: schema("只读列出读取范围内的历史会话元数据，不含正文。阶段令牌仅在开启提交权限时可用，可以省略 taskId。范围以任务正文为准。", {
    taskId: field("string", "任务 id。阶段令牌可省略，传入则必须是本任务"),
  }),
  read_setup_history_session: schema("抽样读取一条历史会话的用户和助手正文。任务正文未开启读取会话正文时拒绝。阶段令牌仅在开启提交权限时可用。", {
    taskId: field("string", "任务 id。阶段令牌可省略，传入则必须是本任务"),
    connectionId: field("string", "宿主机连接 id"),
    agentId: field("string", "会话 id"),
  }, ["connectionId", "agentId"]),
  create_setup_task: schema("在默认项目生成或复用未完成的初始化任务。不新增流程模板。仅 admin。", {
    autoStart: field("boolean", "是否立即启动。默认 false"),
    reuseExisting: field("boolean", "已有未完成初始化任务时是否复用。默认 true"),
    language: { type: "string", enum: ["zh-CN", "en"], description: "任务正文语言，默认 zh-CN" },
    connectionId: field("string", "分析阶段宿主机，可省略"),
    cwd: field("string", "分析阶段工作目录，可省略"),
    modelCandidates: field("array", "分析阶段模型候选，可省略", { items: field("object", "候选模型") }),
  }),
};

function field(type: string | string[], description: string, extra?: Pick<JsonField, "items" | "properties">): JsonField {
  return { type, description, ...extra };
}

function schema(
  description: string,
  properties: ToolSchema["properties"],
  required?: string[],
): { description: string; inputSchema: ToolSchema } {
  return {
    description,
    inputSchema: {
      type: "object",
      properties,
      ...(required ? { required } : {}),
    },
  };
}

function toolSchema(name: string, requireTaskId = false, variant: "default" | "run-reject" | "run-edit" = "default") {
  if (variant === "run-reject") {
    return {
      name,
      description: "把当前任务打回更早阶段。省略 targetStageId 时用本阶段的默认目标。",
      inputSchema: {
        type: "object" as const,
        properties: {
          reason: { type: "string" as const, description: "打回原因" },
          targetStageId: { type: "string" as const, description: "目标阶段 id，可省略" },
          taskId: { type: "string" as const, description: "任务 id，可省略，传入则必须是本任务" },
        },
        required: ["reason"],
      },
    };
  }
  if (variant === "run-edit") {
    return {
      name,
      description: `仅可更新当前任务的需求正文（title、description、acceptanceCriteria）。必须提供 reason，且至少修改其中一个字段。不可改状态或流转字段。taskId 可省略，传入必须等于本任务。${TASK_CARD_TOOL}`,
      inputSchema: {
        type: "object" as const,
        properties: {
          taskId: { type: "string" as const, description: "任务 id，可省略，传入则必须是本任务" },
          title: { type: "string" as const, description: "标题，1 到 160 字" },
          description: { type: "string" as const, description: `说明，0 到 20000 字。${TASK_CARD_FIELD}` },
          acceptanceCriteria: { type: "string" as const, description: `验收标准，0 到 4000 字。${TASK_CARD_FIELD}` },
          reason: { type: "string" as const, description: "变更原因，1 到 2000 字" },
        },
        required: ["reason"],
      },
    };
  }
  const defined = TOOL_SCHEMAS[name];
  const inputSchema = defined?.inputSchema ?? { type: "object" as const, properties: {} };
  if (!requireTaskId || !inputSchema.properties.taskId) {
    return { name, description: defined?.description ?? name, inputSchema };
  }
  const required = [...new Set([...(inputSchema.required ?? []), "taskId"])];
  return { name, description: defined?.description ?? name, inputSchema: { ...inputSchema, required } };
}

function assertToolArgs(name: string, args: Record<string, unknown>, requireTaskId = false): void {
  const defined = TOOL_SCHEMAS[name];
  if (!defined) return;
  if (name === "update_project" && !presentArg(args.id, "string") && !presentArg(args.projectId, "string")) {
    throw new HttpError(400, "bad_field", "项目不能为空。");
  }
  if (name === "update_template" && !presentArg(args.id, "string") && !presentArg(args.templateId, "string")) {
    throw new HttpError(400, "bad_field", "模板不能为空。");
  }
  if (name === "delete_template" && !presentArg(args.id, "string") && !presentArg(args.templateId, "string")) {
    throw new HttpError(400, "bad_field", "模板不能为空。");
  }
  if (requireTaskId && defined.inputSchema.properties.taskId && !presentArg(args.taskId, "string")) {
    throw new HttpError(400, "bad_field", "taskId不能为空。");
  }
  const required = defined.inputSchema.required ?? [];
  for (const key of required) {
    if (!presentArg(args[key], defined.inputSchema.properties[key]?.type)) {
      if (key === "expectedRunId") {
        throw new HttpError(400, "expected_run_required", "请传入当前运行节点 expectedRunId 以防止并发误操作。");
      }
      throw new HttpError(400, "bad_field", `${key}不能为空。`);
    }
  }
  for (const [key, prop] of Object.entries(defined.inputSchema.properties)) {
    if (key === "catalogConnectionId") continue;
    const value = args[key];
    if (value === undefined || value === null || value === "") continue;
    if (!typeOk(value, prop.type)) throw new HttpError(400, "bad_field", `${key}类型不对。`);
  }
}

function presentArg(value: unknown, type: string | string[] | undefined): boolean {
  if (value === undefined) return false;
  const types = Array.isArray(type) ? type : [type ?? "string"];
  if (value === null) return types.includes("null");
  if (typeof value === "string" && types.includes("string")) {
    if (types.includes("null")) return true;
    return value.trim().length > 0;
  }
  return typeOk(value, type ?? "string");
}

function typeOk(value: unknown, type: string | string[]): boolean {
  const types = Array.isArray(type) ? type : [type];
  return types.some((item) => {
    if (item === "null") return value === null;
    if (item === "string") return typeof value === "string";
    if (item === "number") return typeof value === "number" && Number.isFinite(value);
    if (item === "boolean") return typeof value === "boolean";
    if (item === "array") return Array.isArray(value);
    if (item === "object") return Boolean(value) && typeof value === "object" && !Array.isArray(value);
    return true;
  });
}

function toolError(status: number, code: string, message: string) {
  return { content: [{ type: "text", text: JSON.stringify({ status, code, message }) }], isError: true };
}

function text(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new HttpError(400, "bad_field", `${label}不能为空。`);
  return value.trim();
}

function templateDeleteId(args: Record<string, unknown>): string {
  if (args.id !== undefined && args.id !== null && typeof args.id !== "string") {
    throw new HttpError(400, "bad_field", "id类型不对。");
  }
  if (args.templateId !== undefined && args.templateId !== null && typeof args.templateId !== "string") {
    throw new HttpError(400, "bad_field", "templateId类型不对。");
  }
  const id = typeof args.id === "string" ? args.id.trim() : "";
  const templateId = typeof args.templateId === "string" ? args.templateId.trim() : "";
  if (id && templateId && id !== templateId) throw new HttpError(400, "bad_field", "id 与 templateId 不一致。");
  const chosen = id || templateId;
  if (!chosen) throw new HttpError(400, "bad_field", "模板不能为空。");
  return chosen;
}

function versionArg(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new HttpError(400, "bad_field", "配置版本必须是非负整数。");
  }
  return value;
}

function optional(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function hrefOf(value: unknown): string {
  const href = text(value, "链接");
  if ([...href].some((char) => char.charCodeAt(0) < 32)) throw new HttpError(400, "bad_href", "链接里不能有控制字符。");
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) && !/^https?:/i.test(href)) throw new HttpError(400, "bad_href", "只接受 http(s) 链接，或本机路径。");
  return href;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

type JsonRpcRequest = { jsonrpc?: string; id?: number | string | null; method?: string; params?: unknown };
