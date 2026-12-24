import type { TaskTimeoutTriageDto } from "@shared/stage-timeout.js";
import type { Hono } from "hono";
import { isTaskStatus, isWorkflowState } from "@shared/vocab.js";
import type { TaskCurrentAgentDto, TaskListSort } from "@shared/dto/task.js";
import { newId } from "../../crypto.js";
import { buildChecklist, buildEvidencePack, setAcceptanceCheck } from "../../domain/acceptance.js";
import { dispatchTask } from "../../domain/dispatch.js";
import { summarizeTaskCost } from "../../domain/task-cost.js";
import { summarizeTaskHierarchy } from "../../domain/task-links.js";
import { assertTaskNotClosed, isTaskClosed } from "../../domain/task-closure.js";
import { reconcileInboxNotificationTasks } from "../../domain/inbox-reconcile.js";
import { createTask, deleteTask, updateTask } from "../../domain/tasks/service.js";
import { presentSlotWait } from "../../domain/stage-slot.js";
import { readStageStopReason } from "../../domain/stage-stop.js";
import { presentStageWait } from "../../domain/stage-waits.js";
import { presentSetupProposal } from "../../domain/setup-proposal.js";
import { getActiveTaskReviewBriefDetail, listTaskReviewBriefSummaries } from "../../domain/review-briefs.js";
import { assertStageDecisionGates, canAcceptUnstagedTask, closedUpstreamTasks, humanAcceptanceAction, observedPermissions } from "../../domain/workflow/rules.js";
import { httpError } from "../../errors.js";
import { artifactHref, requiredRunId, text } from "../../http/validate.js";
import { presentActivity, presentArtifact, presentAssociation, presentAttachSession, presentAttachment, presentCloseTaskResult, presentComment, presentDispatch, presentStageRun, presentTask, presentTaskStage, presentTaskSummary } from "../present.js";
import { resolveCurrentWorkspace } from "../../paseo/current-workspace.js";
import { resolveLatestHistoricalAgent, resolveStageRunAgentUrl } from "../../paseo/historical-agent.js";
import { resolveListedCurrentAgents } from "../../paseo/current-agent.js";
import { parsePriorityFilter } from "../../priority.js";
import { parseTaskTypeFilter } from "../../task-types.js";
import { redactSensitiveText } from "../../redact.js";
import { isUnreconciledRun } from "../../store/stage-runs.js";
import type { FolioStore } from "../../store/index.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import type { ConnectionRow } from "../../store/connections.js";
import type { TaskRow } from "../../store/tasks.js";
import type { StageRunListSummary, TaskLinkListRow, TaskStageListSummary, TaskStageUnlockSummary, TaskWaitingSummary } from "../../store/task-list-queries.js";
import { eventStreamResponse, listEvents, readEventFilter, readEventStreamFilter } from "../../task-event-http.js";
import { parseAttachSessionBody } from "../shared/attach-session.js";
import { empty, parseBooleanQuery, readBody, record, requireHuman, requireTask, type AppEnv, type FolioAppOptions } from "./context.js";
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
    const summary = parseBooleanQuery(c.req.query("summary"), "summary") ?? false;
    const activeOnly = parseBooleanQuery(c.req.query("activeOnly"), "activeOnly") ?? false;
    const finishedOnly = parseBooleanQuery(c.req.query("finishedOnly"), "finishedOnly") ?? false;
    const finishedLimit = parseOptionalIntRange(c.req.query("finishedLimit"), 0, 50, "task.list_finished_limit_range");
    const limit = parseOptionalIntRange(c.req.query("limit"), 1, 200, "agent.task_limit_range");
    const offset = parseOptionalIntRange(c.req.query("offset"), 0, Number.MAX_SAFE_INTEGER, "task.list_offset_range");
    const sortParam = c.req.query("sort");
    if (sortParam !== undefined && sortParam !== "updated" && sortParam !== "priority" && sortParam !== "finished") {
      throw httpError(400, "bad_field", "task.list_sort_invalid");
    }
    if (activeOnly && finishedOnly) {
      throw httpError(400, "bad_field", "task.list_filter_conflict", { detail: "activeOnly + finishedOnly" });
    }
    if (offset !== undefined && limit === undefined) {
      throw httpError(400, "bad_field", "task.list_offset_requires_limit");
    }
    if (finishedLimit !== undefined) {
      const conflicts: string[] = [];
      if (activeOnly) conflicts.push("activeOnly");
      if (finishedOnly) conflicts.push("finishedOnly");
      if (limit !== undefined) conflicts.push("limit");
      if (offset !== undefined) conflicts.push("offset");
      if (status) conflicts.push("status");
      if (conflicts.length > 0) {
        throw httpError(400, "bad_field", "task.list_filter_conflict", { detail: `finishedLimit + ${conflicts.join("/")}` });
      }
    }
    const sort: TaskListSort = sortParam ?? (finishedOnly ? "finished" : "updated");
    const baseFilter = {
      projectId: empty(c.req.query("projectId")),
      status,
      workflowState,
      q: empty(c.req.query("q")),
      priority: parsePriorityFilter(c.req.query("priority")),
      taskTypeId: parseTaskTypeFilter(opts.store, empty(c.req.query("taskTypeId"))),
      sort,
      summary,
    };
    const enrich = (rows: TaskRow[]) => {
      if (rows.length === 0) return [];
      const runIds = rows.map((row) => row.current_run_id).filter((id): id is string => id != null);
      const currentRuns = opts.store.runs.listStageRunListSummaries(runIds);
      const secrets = opts.secrets.allValues();
      const currentAgents = resolveListedCurrentAgents(opts.store, rows, {
        observe: (connectionId, agentId, endpointGeneration) => opts.bridge.observeBoundAgent(connectionId, agentId, endpointGeneration),
        webBaseUrl: opts.paseoWebBaseUrl,
        secrets,
      }, currentRuns);
      return presentListedTasks(opts.store, rows, currentRuns, currentAgents, summary);
    };
    if (finishedLimit !== undefined) {
      const { status: _ignoredStatus, ...boardFilter } = baseFilter;
      void _ignoredStatus;
      const slice = opts.store.tasks.listBoardTasks(boardFilter, finishedLimit);
      return c.json({
        tasks: enrich(slice.tasks),
        total: slice.total,
        activeCount: slice.activeCount,
        finishedTotal: slice.finishedTotal,
        hasMoreFinished: slice.hasMoreFinished,
      });
    }
    if (limit !== undefined) {
      const effectiveOffset = offset ?? 0;
      const filter = { ...baseFilter, activeOnly: activeOnly || undefined, finishedOnly: finishedOnly || undefined };
      const total = opts.store.tasks.countTasksMatching(filter);
      const rows = opts.store.tasks.listTasks({ ...filter, limit, offset: effectiveOffset });
      return c.json({
        tasks: enrich(rows),
        total,
        hasMore: effectiveOffset + rows.length < total,
      });
    }
    const rows = opts.store.tasks.listTasks({ ...baseFilter, activeOnly: activeOnly || undefined, finishedOnly: finishedOnly || undefined });
    return c.json({ tasks: enrich(rows) });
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
    return eventStreamResponse(opts.store, readEventStreamFilter(c), c.req.raw.signal);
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
      assertStageDecisionGates(opts.store, fresh.id);
      opts.store.tasks.updateTask(task.id, { status: "done", completed_at: now, auto_reject_count: 0, auto_reject_source_stage_id: null, updated_at: now });
      record(opts.store, task.id, actor, "accepted", `${actor.name} 验收通过。`, now);
      reconcileInboxNotificationTasks(opts.store, [task.id], { includeDependents: true, now });
    });
    opts.engine.settleAcceptedTask(task.id, task.project_id);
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
      reconcileInboxNotificationTasks(opts.store, [task.id], { now });
    });
    return c.json({ task: presentTask(opts.store.tasks.getTask(id)!) });
  });

  app.post("/api/tasks/:id/artifacts", async (c) => {
    const actor = requireHuman(c, opts.store);
    const id = c.req.param("id");
    const body = await readBody(c);
    const label = text(body.label, "产物名称", 1, 120);
    const href = artifactHref(body.href);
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
    const input = parseAttachSessionBody(body);
    const result = await opts.engine.attachExternalSession(c.req.param("id"), { kind: "human", name: actor.name }, input);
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
  const stageRoleNames = store.roles.listRoleNamesByIds([...stages, ...archivedStages].map((stage) => stage.role_id));
  return {
    task: presentTask(task),
    costSummary: summarizeTaskCost(task, runs, [...stages, ...archivedStages], new Date()),
    stageStopReason: readStageStopReason(store, task, currentStage, currentRun, opts.secrets.allValues()),
    timeoutTriage: readTaskTimeoutTriage(store, id, currentRun),
    ...(currentRun?.timeout_escalated_at ? { paseoPermissionPending: observedPermissions(store, currentRun).length > 0 } : {}),
    closePreview: opts.engine.closePreview(task, runs),
    closedUpstreams: closedUpstreamTasks(store, id).map((source) => ({ taskId: source.id, title: source.title })),
    acceptanceAction: humanAcceptanceAction(store, task, stages, currentRun),
    setupProposal: (() => {
      const proposal = store.setupProposals.latestSetupProposal(id);
      return proposal ? presentSetupProposal(store, proposal) : null;
    })(),
    activeBrief: getActiveTaskReviewBriefDetail(store, id),
    briefs: listTaskReviewBriefSummaries(store, id),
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
    stages: stages.map((stage) => presentTaskStage(stage, stageRoleNames)),
    commentStageIds: isTaskClosed(task) ? [] : stages.filter((stage) => stage.kind === "agent" && store.runs.latestBoundStageAgent(id, stage.id)).map((stage) => stage.id),
    archivedStages: archivedStages.map((stage) => presentTaskStage(stage, stageRoleNames)),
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
    ...(() => {
      const linkRows = store.tasks.listTaskLinks(id);
      return {
        links: linkRows.map((row) => presentHumanTaskLink(store, row, id)),
        ...summarizeTaskHierarchy(store, id, linkRows),
      };
    })(),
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

function parseOptionalIntRange(
  raw: string | undefined,
  min: number,
  max: number,
  errorKey: "task.list_finished_limit_range" | "agent.task_limit_range" | "task.list_offset_range",
): number | undefined {
  if (raw === undefined) return undefined;
  const pattern = min === 0 ? /^(?:0|[1-9]\d*)$/ : /^[1-9]\d*$/;
  if (!pattern.test(raw)) throw httpError(400, "bad_field", errorKey);
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw httpError(400, "bad_field", errorKey);
  }
  return parsed;
}

function presentListedTasks(
  store: FolioStore,
  tasks: TaskRow[],
  currentRuns: ReadonlyMap<string, StageRunListSummary>,
  currentAgents: ReadonlyMap<string, TaskCurrentAgentDto | null>,
  summary = false,
) {
  const taskIds = tasks.map((row) => row.id);
  const taskById = new Map(tasks.map((row) => [row.id, row]));
  const waitingTaskIds = new Set(tasks.filter((row) => row.workflow_state === "waiting_dependencies").map((row) => row.id));

  const stageCountByTask = new Map<string, number>();
  const currentStageByTask = new Map<string, TaskStageListSummary>();
  for (const stage of store.workflow.listActiveTaskStageSummaries(taskIds)) {
    stageCountByTask.set(stage.task_id, (stageCountByTask.get(stage.task_id) ?? 0) + 1);
    const owner = taskById.get(stage.task_id);
    if (owner && owner.current_stage_id === stage.id) currentStageByTask.set(stage.task_id, stage);
  }

  const linkCountByTask = new Map<string, number>();
  const incomingBlocksByTarget = new Map<string, TaskLinkListRow[]>();
  const missingSourceIds: string[] = [];
  for (const link of store.tasks.listTaskLinksForTasks(taskIds)) {
    if (taskById.has(link.source_task_id)) {
      linkCountByTask.set(link.source_task_id, (linkCountByTask.get(link.source_task_id) ?? 0) + 1);
    }
    if (link.target_task_id !== link.source_task_id && taskById.has(link.target_task_id)) {
      linkCountByTask.set(link.target_task_id, (linkCountByTask.get(link.target_task_id) ?? 0) + 1);
    }
    if (link.relation === "blocks" && waitingTaskIds.has(link.target_task_id)) {
      const list = incomingBlocksByTarget.get(link.target_task_id);
      if (list) list.push(link);
      else incomingBlocksByTarget.set(link.target_task_id, [link]);
      if (!taskById.has(link.source_task_id)) missingSourceIds.push(link.source_task_id);
    }
  }

  const upstreamById = new Map<string, TaskWaitingSummary>();
  if (incomingBlocksByTarget.size > 0) {
    for (const row of tasks) upstreamById.set(row.id, { id: row.id, title: row.title, status: row.status });
    if (missingSourceIds.length > 0) {
      for (const summary of store.tasks.listTaskWaitingSummaries(missingSourceIds)) {
        upstreamById.set(summary.id, summary);
      }
    }
  }

  const unlockStageIds: string[] = [];
  for (const links of incomingBlocksByTarget.values()) {
    for (const link of links) {
      const source = upstreamById.get(link.source_task_id);
      if (source && source.status !== "done" && link.unlock_stage_id) {
        unlockStageIds.push(link.unlock_stage_id);
      }
    }
  }
  const unlockStageById = new Map<string, TaskStageUnlockSummary>();
  if (unlockStageIds.length > 0) {
    for (const stage of store.workflow.listTaskStageUnlockSummaries(unlockStageIds)) {
      unlockStageById.set(stage.id, stage);
    }
  }

  return tasks.map((row) => {
    const current = currentStageByTask.get(row.id) ?? null;
    const waitingOn = waitingTaskIds.has(row.id)
      ? (incomingBlocksByTarget.get(row.id) ?? []).flatMap((link) => {
          const source = upstreamById.get(link.source_task_id);
          if (!source || source.status === "done") return [];
          const stage = link.unlock_stage_id ? unlockStageById.get(link.unlock_stage_id) ?? null : null;
          if (stage && stage.archived_at === null && stage.task_id === source.id && stage.status === "delivered") return [];
          return [{
            taskId: link.source_task_id,
            title: source.title,
            unlockStageName: link.unlock_stage_id ? stage?.name ?? null : null,
          }];
        })
      : undefined;
    return {
      ...(summary ? presentTaskSummary(row) : presentTask(row)),
      currentStageName: current?.name ?? null,
      currentStageKind: current?.kind ?? null,
      currentStagePosition: current ? current.position + 1 : null,
      stageCount: stageCountByTask.get(row.id) ?? 0,
      linkCount: linkCountByTask.get(row.id) ?? 0,
      currentRunUnreconciled: isUnreconciledRun(row.current_run_id ? currentRuns.get(row.current_run_id) ?? null : null),
      waitingOn,
      currentAgent: currentAgents.get(row.id) ?? null,
    };
  });
}

function insertArtifact(store: FolioStore, taskId: string, artifact: { label: string; href: string }, createdBy: string) {
  const row = {
    id: newId("art"),
    task_id: taskId,
    label: artifact.label,
    href: artifact.href,
    created_by: createdBy,
    created_at: new Date().toISOString(),
  };
  store.collaboration.insertArtifact(row);
  return row;
}

function readTaskTimeoutTriage(
  store: FolioStore,
  taskId: string,
  currentRun: StageRunRow | null,
): TaskTimeoutTriageDto | null {
  const asTriage = store.timeoutTriage.getByTriageTaskId(taskId);
  if (asTriage) {
    const sourceTask = store.tasks.getTask(asTriage.source_task_id);
    const sourceStage = store.workflow.getTaskStage(asTriage.source_stage_id);
    return {
      role: "triage",
      triageRunId: asTriage.id,
      sourceTaskId: asTriage.source_task_id,
      sourceTaskTitle: sourceTask?.title ?? null,
      sourceStageId: asTriage.source_stage_id,
      sourceStageName: sourceStage?.name ?? null,
      sourceRunId: asTriage.source_run_id,
      escalationCount: asTriage.escalation_count,
      sourceTimeoutSource: asTriage.source_timeout_source,
      status: asTriage.status,
      createdAt: asTriage.created_at,
      updatedAt: asTriage.updated_at,
    };
  }
  if (!currentRun?.timeout_escalated_at) return null;
  const escalationCount = currentRun.timeout_escalation_count ?? 0;
  const asSource = escalationCount > 0
    ? store.timeoutTriage.getBySourceRunEscalation(currentRun.id, escalationCount)
    : store.timeoutTriage.getLatestBySourceRun(currentRun.id);
  if (!asSource) return null;
  const triageTask = asSource.triage_task_id ? store.tasks.getTask(asSource.triage_task_id) : null;
  return {
    role: "source",
    triageRunId: asSource.id,
    sourceRunId: asSource.source_run_id,
    escalationCount: asSource.escalation_count,
    sourceTimeoutSource: asSource.source_timeout_source,
    status: asSource.status,
    skipReason: asSource.skip_reason,
    triageTaskId: triageTask ? triageTask.id : null,
    triageTaskTitle: triageTask?.title ?? null,
    createdAt: asSource.created_at,
    updatedAt: asSource.updated_at,
  };
}