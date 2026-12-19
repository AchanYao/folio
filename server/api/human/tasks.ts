import type { Hono } from "hono";
import { isTaskStatus, isWorkflowState } from "@shared/vocab.js";
import type { TaskCurrentAgentDto } from "@shared/dto/task.js";
import { newId } from "../../crypto.js";
import { buildChecklist, buildEvidencePack, setAcceptanceCheck } from "../../domain/acceptance.js";
import { dispatchTask } from "../../domain/dispatch.js";
import { summarizeTaskCost } from "../../domain/task-cost.js";
import { assertTaskNotClosed, isTaskClosed } from "../../domain/task-closure.js";
import { createTask, deleteTask, updateTask } from "../../domain/tasks/service.js";
import { presentSlotWait } from "../../domain/stage-slot.js";
import { readStageStopReason } from "../../domain/stage-stop.js";
import { presentStageWait } from "../../domain/stage-waits.js";
import { presentSetupProposal } from "../../domain/setup-proposal.js";
import { canAcceptUnstagedTask, closedUpstreamTasks, humanAcceptanceAction, isBlockSatisfied, observedPermissions } from "../../domain/workflow/rules.js";
import { httpError } from "../../errors.js";
import { optionalId, requiredRunId, text } from "../../http/validate.js";
import { presentActivity, presentArtifact, presentAssociation, presentAttachSession, presentAttachment, presentCloseTaskResult, presentComment, presentDispatch, presentStageRun, presentTask, presentTaskStage } from "../present.js";
import { resolveCurrentWorkspace } from "../../paseo/current-workspace.js";
import { resolveLatestHistoricalAgent, resolveStageRunAgentUrl } from "../../paseo/historical-agent.js";
import { resolveListedCurrentAgents } from "../../paseo/current-agent.js";
import { parsePriorityFilter } from "../../priority.js";
import { redactSensitiveText } from "../../redact.js";
import { startWorktreeFromBody } from "../../project-fields.js";
import { isUnreconciledRun } from "../../store/stage-runs.js";
import type { FolioStore } from "../../store/index.js";
import type { ConnectionRow } from "../../store/connections.js";
import type { TaskRow } from "../../store/tasks.js";
import { eventStreamResponse, listEvents, readEventFilter } from "../../task-event-http.js";
import { booleanOrUndefined, empty, readBody, record, requireHuman, requireTask, type AppEnv, type FolioAppOptions } from "./context.js";
import { presentHumanTaskLink } from "./links.js";

export function mountHumanTasksApi(app: Hono<AppEnv>, opts: FolioAppOptions, waitTimeoutMs: number): void {
  app.get("/api/tasks", (c) => {
    requireHuman(c, opts.store);
    const workflowState = c.req.query("workflowState");
    if (workflowState !== undefined && !isWorkflowState(workflowState)) {
      throw httpError(400, "bad_workflow_state", "workflow.invalid_state");
    }
    const status = empty(c.req.query("status"));
    if (status && !isTaskStatus(status)) throw httpError(400, "bad_status", "task.unknown_status");
    const tasks = opts.store.tasks.listTasks({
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
    const task = createTask(opts.store, actor, body);
    return c.json({ task: presentTask(task) }, 201);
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

  app.put("/api/tasks/:id/acceptance-checks/:itemKey", async (c) => {
    const actor = requireHuman(c, opts.store);
    if (!c.req.header("origin")) throw httpError(403, "origin", "auth.origin_rejected");
    const body = await readBody(c);
    const acceptanceChecklist = setAcceptanceCheck(opts.store, c.req.param("id"), c.req.param("itemKey"), body, actor.name);
    return c.json({ acceptanceChecklist });
  });

  app.post("/api/tasks/:id/close", async (c) => {
    const actor = requireHuman(c, opts.store);
    return c.json(presentCloseTaskResult(await opts.engine.closeTask(c.req.param("id"), actor, await readBody(c))));
  });

  app.patch("/api/tasks/:id", async (c) => {
    const actor = requireHuman(c, opts.store);
    const task = await updateTask(opts, actor, c.req.param("id"), await readBody(c));
    return c.json({ task: presentTask(task) });
  });

  app.delete("/api/tasks/:id", async (c) => {
    requireHuman(c, opts.store);
    await deleteTask(opts, c.req.param("id"));
    return c.json({ ok: true });
  });

  app.post("/api/tasks/:id/accept", async (c) => {
    const actor = requireHuman(c, opts.store);
    const task = requireTask(opts.store, c.req.param("id"));
    assertTaskNotClosed(task);
    if (opts.store.workflow.taskHasStages(task.id)) {
      const body = await readBody(c);
      const expectedRunId = requiredRunId(body.expectedRunId);
      await opts.engine.acceptTask(task.id, { kind: "human", name: actor.name }, expectedRunId);
      return c.json({ task: presentTask(opts.store.tasks.getTask(task.id)!) });
    }
    const now = new Date().toISOString();
    opts.store.transaction(() => {
      const fresh = requireTask(opts.store, task.id);
      assertTaskNotClosed(fresh);
      if (opts.store.workflow.taskHasStages(fresh.id)) {
        throw httpError(409, "workflow_managed", "task.accept_via_stage");
      }
      if (!canAcceptUnstagedTask(fresh)) {
        throw httpError(409, "not_awaiting", "task.accept_awaiting_only");
      }
      opts.store.tasks.updateTask(task.id, { status: "done", completed_at: now, auto_reject_count: 0, auto_reject_source_stage_id: null, updated_at: now });
      record(opts.store, task.id, actor, "accepted", `${actor.name} 验收通过。`, now);
    });
    await opts.engine.evaluateBlockedDependents(task.id);
    await opts.engine.drainWaitingSlots(task.project_id);
    return c.json({ task: presentTask(opts.store.tasks.getTask(task.id)!) });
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
      if (task.status !== "awaiting_review") throw httpError(409, "not_awaiting", "task.send_back_awaiting_only");
      if (opts.store.workflow.taskHasStages(task.id)) throw httpError(409, "workflow_managed", "task.send_back_stage");
      opts.store.tasks.updateTask(task.id, { status: "in_progress", updated_at: now });
      opts.store.tasks.resetAcceptanceChecks(task.id);
      record(opts.store, task.id, actor, "rejected", `退回：${note}`, now);
    });
    return c.json({ task: presentTask(opts.store.tasks.getTask(id)!) });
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
    const connection = opts.store.connections.getConnection(connectionId);
    if (!connection) throw httpError(404, "not_found", "connection.not_found");
    const existing = opts.store.tasks.getAssociation(task.id, connectionId, agentId);
    if (existing) return c.json({ association: presentAssociation(existing) });
    const view = opts.bridge.viewOne(connectionId);
    const agent = view.agents.find((item) => item.id === agentId);
    if (!agent) {
      throw httpError(404, "agent_missing", "task.agent_missing");
    }
    if (view.freshness !== "live") {
      throw httpError(409, "stale_snapshot", "task.stale_snapshot");
    }
    const row = {
      id: newId("asc"),
      task_id: task.id,
      connection_id: connectionId,
      agent_id: agentId,
      agent_title: agent.title || agent.id,
      created_at: new Date().toISOString(),
    };
    opts.store.tasks.insertAssociation(row);
    record(opts.store, task.id, actor, "associated", `关联了会话「${row.agent_title}」。还没有派发。`);
    return c.json({ association: presentAssociation(row) }, 201);
  });

  app.delete("/api/tasks/:id/associations/:associationId", (c) => {
    const actor = requireHuman(c, opts.store);
    const task = requireTask(opts.store, c.req.param("id"));
    const rows = opts.store.tasks.listAssociations(task.id);
    const row = rows.find((item) => item.id === c.req.param("associationId"));
    if (!row) throw httpError(404, "not_found", "link.not_found");
    opts.store.tasks.deleteAssociation(row.id);
    record(opts.store, task.id, actor, "dissociated", `取消了和「${row.agent_title}」的关联。`);
    return c.json({ ok: true });
  });

  app.post("/api/tasks/:id/dispatch", async (c) => {
    const actor = requireHuman(c, opts.store);
    const task = requireTask(opts.store, c.req.param("id"));
    assertTaskNotClosed(task);
    if (opts.store.workflow.taskHasStages(task.id)) {
      throw httpError(409, "workflow_managed", "task.workflow_dispatch");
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
    return c.json({ dispatch: presentDispatch(opts.store.tasks.getDispatch(row.id) ?? row) });
  });

  app.post("/api/tasks/:id/attach-session", async (c) => {
    const actor = requireHuman(c, opts.store);
    const body = await readBody(c);
    const sendPrompt = booleanOrUndefined(body.sendPrompt, "sendPrompt") ?? false;
    if (sendPrompt) {
      throw httpError(400, "send_prompt_unsupported", "task.send_prompt_unsupported");
    }
    const templateId = optionalTemplateId(body.templateId);
    const stageId = optionalId(body.stageId, "阶段");
    const templateStageId = optionalId(body.templateStageId, "模板阶段");
    if (stageId && templateStageId) {
      throw httpError(400, "bad_field", "task.stage_and_template_stage");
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
    return c.json(presentAttachSession(result), 201);
  });
}

function taskDetail(opts: FolioAppOptions, id: string) {
  const store = opts.store;
  const task = requireTask(store, id);
  const stages = store.workflow.listTaskStages(id);
  const archivedStages = store.workflow.listArchivedTaskStages(id);
  const runs = store.runs.listStageRuns(id);
  const connections = new Map<string, ConnectionRow | null>();
  const loadConnection = (connectionId: string): ConnectionRow | null => {
    if (connections.has(connectionId)) return connections.get(connectionId) ?? null;
    const row = store.connections.getConnection(connectionId);
    connections.set(connectionId, row);
    return row;
  };
  const currentRun = runs.find((run) => run.id === task.current_run_id) ?? null;
  const currentStage = stages.find((stage) => stage.id === task.current_stage_id) ?? null;
  const artifacts = store.collaboration.listArtifacts(id);
  const attachments = store.collaboration.listAttachments(id);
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
    setupProposal: (() => {
      const proposal = store.setupProposals.latestSetupProposal(id);
      return proposal ? presentSetupProposal(store, proposal) : null;
    })(),
    slotWait: presentSlotWait(store, task),
    evidencePack,
    acceptanceChecklist: buildChecklist(store, task, evidencePack.evidences),
    acceptanceChecklistRevision: task.acceptance_checklist_revision,
    artifacts: artifacts.map(presentArtifact),
    activity: store.collaboration.listActivity(id).map((row) => {
      const activity = presentActivity(row);
      return { ...activity, body: redactSensitiveText(activity.body, secrets) };
    }),
    associations: store.tasks.listAssociations(id).map(presentAssociation),
    dispatches: store.tasks.listDispatches(id).map(presentDispatch),
    stages: stages.map(presentTaskStage),
    commentStageIds: isTaskClosed(task) ? [] : stages.filter((stage) => stage.kind === "agent" && store.runs.latestBoundStageAgent(id, stage.id)).map((stage) => stage.id),
    archivedStages: archivedStages.map(presentTaskStage),
    runs: runs.map((row) => {
      const run = {
        ...presentStageRun(row),
        paseoWorkspaceId: row.paseo_workspace_id,
        paseoAgentUrl: resolveStageRunAgentUrl(row, loadConnection, opts.paseoWebBaseUrl),
      };
      return { ...run, error: redact(run.error), lastMessage: redact(run.lastMessage) };
    }),
    comments: store.collaboration.listComments(id).map(presentComment),
    attachments: attachments.map(presentAttachment),
    links: store.tasks.listTaskLinks(id).map((row) => presentHumanTaskLink(store, row, id)),
    stageWait: (() => {
      const wait = store.workflow.activeStageWait(id);
      return wait ? presentStageWait(store, wait) : null;
    })(),
    currentWorkspace: resolveCurrentWorkspace({
      task,
      store,
      bridge: opts.bridge,
      webBaseUrl: opts.paseoWebBaseUrl,
    }),
    latestHistoricalAgent: resolveLatestHistoricalAgent({
      task,
      currentStage,
      stages,
      archivedStages,
      runs,
      loadConnection,
      webBaseUrl: opts.paseoWebBaseUrl,
    }),
  };
}

function presentListedTask(store: FolioStore, row: TaskRow, currentAgent: TaskCurrentAgentDto | null) {
  const stages = store.workflow.listTaskStages(row.id);
  const current = stages.find((stage) => stage.id === row.current_stage_id) ?? null;
  const links = store.tasks.listTaskLinks(row.id);
  const waitingOn = row.workflow_state === "waiting_dependencies" ? links
    .filter((link) => link.target_task_id === row.id && !isBlockSatisfied(store, link))
    .map((link) => ({
      taskId: link.source_task_id,
      title: store.tasks.getTask(link.source_task_id)?.title ?? link.source_task_id,
      unlockStageName: link.unlock_stage_id ? store.workflow.getTaskStage(link.unlock_stage_id)?.name ?? null : null,
    })) : undefined;
  return {
    ...presentTask(row),
    currentStageName: current?.name ?? null,
    currentStageKind: current?.kind ?? null,
    currentStagePosition: current ? current.position + 1 : null,
    stageCount: stages.length,
    linkCount: links.length,
    currentRunUnreconciled: isUnreconciledRun(row.current_run_id ? store.runs.getStageRun(row.current_run_id) : null),
    waitingOn,
    currentAgent,
  };
}

function insertArtifact(store: FolioStore, taskId: string, body: Record<string, unknown>, createdBy: string) {
  const row = {
    id: newId("art"),
    task_id: taskId,
    label: text(body.label, "产物名称", 1, 120),
    href: hrefOf(body.href),
    created_by: createdBy,
    created_at: new Date().toISOString(),
  };
  store.collaboration.insertArtifact(row);
  return row;
}

function optionalTemplateId(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return text(value, "模板", 1, 80);
}

function hrefOf(value: unknown): string {
  const href = text(value, "链接", 1, 2000);
  if ([...href].some((char) => char.charCodeAt(0) < 32)) throw httpError(400, "bad_href", "link.bad_href_control");
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) && !/^https?:/i.test(href)) {
    throw httpError(400, "bad_href", "link.bad_href_scheme");
  }
  return href;
}