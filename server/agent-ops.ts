import { rejectHardLimit } from "@shared/reject-policy.js";
import type { FolioActor } from "./actors.js";
import { newId } from "./crypto.js";
import type { CommentRow, DeskStore, ModelRespawnHandoff, StageRejection, StageRunRow, TaskRow } from "./db.js";
import { rejectLimitGuidance } from "./domain/reject-guidance.js";
import { pageAscending, previewText, PROMPT_HISTORY_LIMIT } from "./domain/task-history.js";
import type { WorkflowEngine } from "./domain/workflow.js";
import { HttpError } from "./errors.js";
import { assertTaskNotClosed } from "./domain/task-closure.js";
import { publishComment } from "./events/bus.js";
import {
  presentArtifact,
  presentAttachment,
  presentComment,
  presentStageRun,
  presentTask,
  presentTaskLink,
  presentTaskStage,
} from "./present.js";
import { assertStageRunCurrent } from "./workflow-api.js";

const OPEN_RUN: Record<string, true> = {
  running: true,
  waiting_human: true,
  waiting_timer: true,
  awaiting_delivery: true,
  starting: true,
};

export function requireTaskAccess(store: DeskStore, id: string, actor: FolioActor): TaskRow {
  const task = store.getTask(id);
  if (!task) throw new HttpError(404, "not_found", "任务不存在。");
  if (actor.kind === "run" && actor.taskId !== task.id) throw new HttpError(403, "forbidden", "阶段令牌只能访问自己的任务。");
  return task;
}

export function listVisibleTasks(
  store: DeskStore,
  actor: FolioActor,
  query: { projectId?: string; status?: string; q?: string },
): TaskRow[] {
  if (actor.kind === "run") {
    const task = store.getTask(actor.taskId);
    return task ? [task] : [];
  }
  return store.listTasks(query);
}

export function readTaskContext(
  store: DeskStore,
  actor: FolioActor,
  taskId: string,
  query: { mode?: unknown; runId?: unknown },
) {
  const task = requireTaskAccess(store, taskId, actor);
  if (actor.kind === "run") assertStageRunCurrent(store, task.id, actor.stageRunId, actor.tokenId);
  const { mode } = query;
  if (mode !== undefined && mode !== "stage" && mode !== "full") {
    throw new HttpError(400, "bad_field", "mode 必须是 stage 或 full。");
  }
  let runId: string | undefined;
  if (query.runId !== undefined) {
    if (typeof query.runId !== "string" || !query.runId.trim()) throw new HttpError(400, "bad_field", "runId 必须是非空字符串。");
    runId = query.runId.trim();
    if (actor.kind === "run" && runId !== actor.stageRunId) {
      throw new HttpError(403, "forbidden", "阶段令牌只能按自己的运行读取首读上下文。");
    }
  }
  if (mode !== "stage" && runId === undefined) return buildTaskContext(store, task.id);
  const selectedRunId = runId ?? (actor.kind === "run" ? actor.stageRunId : task.current_run_id);
  const found = selectedRunId ? store.getStageRun(selectedRunId) : null;
  const run = found?.task_id === task.id ? found : null;
  if (runId !== undefined && !run) throw new HttpError(404, "not_found", "阶段运行不存在。");
  return mode === "stage" ? buildStageContext(store, task, run) : buildTaskContext(store, task.id);
}

function buildStageContext(store: DeskStore, task: TaskRow, run: StageRunRow | null) {
  const stageId = run?.task_stage_id ?? task.current_stage_id;
  const stage = stageId ? store.getTaskStage(stageId) : null;
  const stages = store.listTaskStages(task.id);
  const canReject = stage != null && stages.some(({ position }) => position < stage.position);
  const defaultReject = stage?.default_reject_position != null
    ? stages.find(({ position }) => position === stage.default_reject_position && position < stage.position)
    : undefined;
  const canEditTask = stage?.allow_agent_edit_task === 1;
  const handoff = run?.handoff_json ? JSON.parse(run.handoff_json) as ModelRespawnHandoff : null;
  // createAgent can start executing before its ACK binds the replacement to the run.
  const startingReplacement = run?.pending_switch_json ? handoff : null;
  const attachments = store.listAttachments(task.id, 50).map(({ id, filename, mime_type, size_bytes, created_at }) => ({
    id, filename, mimeType: mime_type, sizeBytes: size_bytes, createdAt: created_at,
  }));
  const attachmentsTotal = store.countAttachments(task.id);
  return {
    task: {
      id: task.id, projectId: task.project_id, projectName: task.project_name ?? "", title: task.title,
      description: task.description, acceptanceCriteria: task.acceptance_criteria,
      status: task.status, workflowState: task.workflow_state,
      currentStageId: task.current_stage_id, currentRunId: task.current_run_id,
      maxRejects: task.max_rejects, autoRejectCount: task.auto_reject_count, nextAction: task.next_action,
      external: { ref: task.external_ref, url: task.external_url, sourceId: task.external_source_id },
    },
    currentRun: run ? {
      id: run.id, taskStageId: run.task_stage_id, stageName: stage?.name ?? run.task_stage_id,
      attempt: run.attempt, kind: run.kind, status: run.status, startedAt: run.started_at,
      provider: startingReplacement?.toProvider ?? run.provider,
      candidateIndex: startingReplacement?.toCandidateIndex ?? run.candidate_index,
    } : null,
    currentStage: stage ? {
      id: stage.id, position: stage.position, name: stage.name, kind: stage.kind,
      promptTemplate: stage.prompt_template, autoAdvance: stage.auto_advance === 1,
      allowAgentEditTask: canEditTask, defaultRejectPosition: stage.default_reject_position,
    } : null,
    stagesSummary: stages.map(({ id, position, name, kind, status }) => ({ id, position, name, kind, status })),
    rules: {
      modeGuidance: "Complete this stage independently and end your reply with a clear delivery summary.",
      deliverableStatuses: Object.keys(OPEN_RUN),
      deliveryGuidance: "When finished, call deliver_stage with a delivery summary. Omit stageRunId or use this run's ID, never an old run ID. Only the current open run can be delivered. Human-only stages require authorization.",
      canReject,
      defaultRejectStage: defaultReject ? { id: defaultReject.id, name: defaultReject.name, position: defaultReject.position } : null,
      autoRejectCount: task.auto_reject_count,
      maxRejects: task.max_rejects,
      hardRejectLimit: rejectHardLimit(task.max_rejects),
      rejectLimitGuidance: rejectLimitGuidance(task, true, canReject) || null,
      rejectGuidance: canReject
        ? `With a stage token, call reject_stage with a reason to send work back to an earlier stage only. ${defaultReject ? `Omitting targetStageId sends the task back to "${defaultReject.name}".` : "Supply targetStageId."} Once the hard limit is reached, further automatic send-backs are blocked and handed to a human. Admins must supply the current stageId and expectedRunId.`
        : "A stage token cannot send this task back because there is no earlier stage.",
      canEditTask,
      editableFields: canEditTask ? ["title", "description", "acceptanceCriteria"] : [],
      editGuidance: canEditTask ? "Use the current stage token to call update_task and edit the task requirements. A reason is required and changes are recorded automatically." : null,
    },
    rejection: run?.rejection_json ? JSON.parse(run.rejection_json) as StageRejection : null,
    handoff,
    historySummary: store.taskHistoryCounts(task.id),
    readMore: {
      comments: "get_task_comments", runs: "get_stage_runs", linkedTask: "get_linked_task",
      attachments: "Download raw bytes directly from the configured Folio service with Authorization: Bearer <token>; no Folio CLI or local site is needed. "
        + "For this task: GET /api/agent/v1/tasks/{taskId}/attachments/{attachmentId}. "
        + "With a stage token, download from a directly linked task: GET /api/agent/v1/tasks/{taskId}/linked/{linkedTaskId}/attachments/{attachmentId} (put this stage's task ID first). "
        + "Encode each ID as a path segment. Read the full context if you need the complete attachment list.",
    },
    attachments, attachmentsTotal, attachmentsOmitted: attachmentsTotal - attachments.length,
    artifacts: store.listArtifacts(task.id).map(({ id, label, href }) => ({ id, label, href })),
    links: store.listTaskLinks(task.id).map((row) => {
      const { id, relation, unlockStageId, unlockStageName, peer } = presentTaskLink(store, row, task.id);
      const { id: peerId, title, projectName, status, workflowState, currentStageName } = peer;
      return {
        id, relation, unlockStageId, unlockStageName,
        peer: { id: peerId, title, projectName, status, workflowState, currentStageName },
        peerAttachmentsCount: store.countAttachments(peerId),
      };
    }),
  };
}

function buildTaskContext(store: DeskStore, taskId: string) {
  const task = store.getTask(taskId);
  if (!task) throw new HttpError(404, "not_found", "任务不存在。");
  const source = task.external_source_id ? store.getEventSource(task.external_source_id) : null;
  const commentRows = store.listComments(taskId);
  const runRows = store.listStageRuns(taskId);
  const comments = commentRows.slice(-PROMPT_HISTORY_LIMIT).map((row) => commentView(store, row, false));
  const runs = runRows.slice(-PROMPT_HISTORY_LIMIT).map((row) => namedRun(store, row, false));
  return {
    task: presentTask(task),
    stages: store.listTaskStages(taskId).map(presentTaskStage),
    runs,
    comments,
    commentsMeta: historyMeta(commentRows.length, comments),
    runsMeta: historyMeta(runRows.length, runs),
    attachments: store.listAttachments(taskId).map(presentAttachment),
    artifacts: store.listArtifacts(taskId).map(presentArtifact),
    links: store.listTaskLinks(taskId).map((row) => {
      const peerId = row.source_task_id === taskId ? row.target_task_id : row.source_task_id;
      const latest = store.listStageRuns(peerId).filter((run) => run.status === "delivered").at(-1);
      return {
        ...presentTaskLink(store, row, taskId),
        latestDelivery: latest?.delivery_summary ?? null,
        peerAttachments: store.listAttachments(peerId).map(presentAttachment),
      };
    }),
    external: {
      ref: task.external_ref,
      url: task.external_url,
      sourceId: task.external_source_id,
      sourceType: source?.source_type ?? null,
      sourceName: source?.name ?? null,
    },
  };
}

export function readTaskComments(
  store: DeskStore,
  actor: FolioActor,
  taskId: string,
  query: { commentId?: unknown; limit?: unknown; beforeId?: unknown; full?: unknown },
) {
  const task = requireTaskAccess(store, taskId, actor);
  if (actor.kind === "run") assertStageRunCurrent(store, task.id, actor.stageRunId, actor.tokenId);
  const commentId = optionalId(query.commentId);
  if (commentId) {
    const row = store.getComment(commentId);
    if (!row || row.task_id !== task.id) throw new HttpError(404, "not_found", "评论不存在。");
    return { comment: commentView(store, row, true) };
  }
  const rows = store.listComments(task.id);
  const page = pageAscending(rows, optionalId(query.beforeId), historyLimit(query.limit));
  if (page.missingCursor) throw new HttpError(404, "not_found", "评论不存在。");
  const full = historyFull(query.full);
  return {
    comments: page.page.map((row) => commentView(store, row, full)),
    total: page.total,
    hasMore: page.hasMore,
    nextBeforeId: page.nextBeforeId,
  };
}

export function readStageRuns(
  store: DeskStore,
  actor: FolioActor,
  taskId: string,
  query: { runId?: unknown; limit?: unknown; beforeId?: unknown; full?: unknown },
) {
  const task = requireTaskAccess(store, taskId, actor);
  if (actor.kind === "run") assertStageRunCurrent(store, task.id, actor.stageRunId, actor.tokenId);
  const runId = optionalId(query.runId);
  if (runId) {
    const row = store.getStageRun(runId);
    if (!row || row.task_id !== task.id) throw new HttpError(404, "not_found", "阶段运行不存在。");
    return { run: namedRun(store, row, true) };
  }
  const rows = store.listStageRuns(task.id);
  const page = pageAscending(rows, optionalId(query.beforeId), historyLimit(query.limit));
  if (page.missingCursor) throw new HttpError(404, "not_found", "阶段运行不存在。");
  const full = historyFull(query.full);
  return {
    runs: page.page.map((row) => namedRun(store, row, full)),
    total: page.total,
    hasMore: page.hasMore,
    nextBeforeId: page.nextBeforeId,
  };
}

export function linkedTaskContext(store: DeskStore, actor: FolioActor, taskId: string, linkedTaskId: string) {
  requireTaskAccess(store, taskId, actor);
  const linked = store.listTaskLinks(taskId).some((link) => link.source_task_id === linkedTaskId || link.target_task_id === linkedTaskId);
  if (!linked) throw new HttpError(403, "not_linked", "任务没有关联。");
  const context = buildTaskContext(store, linkedTaskId);
  const back = store.listTaskLinks(linkedTaskId).filter((link) => link.source_task_id === taskId || link.target_task_id === taskId);
  return {
    ...context,
    links: back.map((row) => presentTaskLink(store, row, linkedTaskId)),
  };
}

export function addTaskComment(store: DeskStore, actor: FolioActor, taskId: string, body: unknown) {
  const task = requireTaskAccess(store, taskId, actor);
  const commentBody = text(body, "评论", 1, 20000);
  const row = store.transaction(() => {
    if (actor.kind === "run") assertStageRunCurrent(store, task.id, actor.stageRunId, actor.tokenId);
    const saved = {
      id: newId("cmt"),
      task_id: task.id,
      stage_run_id: actor.kind === "run" ? actor.stageRunId : null,
      actor_type: "agent" as const,
      actor_name: actor.name,
      body: commentBody,
      created_at: new Date().toISOString(),
    };
    store.insertComment(saved);
    return saved;
  });
  publishComment(row);
  return row;
}

export async function deliverForActor(
  store: DeskStore,
  engine: WorkflowEngine,
  actor: FolioActor,
  taskId: string,
  body: Record<string, unknown>,
  responseFinished?: Promise<boolean>,
): Promise<TaskRow> {
  const task = requireTaskAccess(store, taskId, actor);
  const summary = body.summary === undefined ? "" : text(body.summary, "交付摘要", 0, 20000);
  if (actor.kind === "run") assertStageRunCurrent(store, task.id, actor.stageRunId, actor.tokenId);
  assertTaskNotClosed(task);
  const requested = typeof body.stageRunId === "string" && body.stageRunId.trim() ? body.stageRunId.trim() : undefined;
  if (actor.kind === "run") {
    if (requested && requested !== actor.stageRunId) throw new HttpError(403, "forbidden", "阶段令牌只能交付自己的阶段运行。");
    await engine.deliverStage(task.id, actor.stageRunId, { kind: "agent", name: actor.name, stageRunId: actor.stageRunId, tokenId: actor.tokenId }, { summary, responseFinished });
    return store.getTask(task.id) ?? task;
  }
  const run = requested ? store.getStageRun(requested) : activeRun(store, task.id);
  if (!run || run.task_id !== task.id) throw new HttpError(404, "not_found", "阶段运行不存在。");
  await engine.deliverStage(task.id, run.id, {
    kind: "agent",
    name: actor.name,
    stageRunId: run.id,
    allowWorkflowAdmin: true,
    allowHumanStage: actor.canApproveHumanStages,
  }, { summary, responseFinished });
  return store.getTask(task.id) ?? task;
}

export function activeRun(store: DeskStore, taskId: string, stageId?: string) {
  return store.listStageRuns(taskId).filter((run) => (!stageId || run.task_stage_id === stageId) && OPEN_RUN[run.status] === true).at(-1) ?? null;
}

function historyMeta(total: number, shown: Array<{ truncated: boolean }>) {
  const omitted = total - shown.length;
  return {
    total,
    shown: shown.length,
    omitted,
    hasMore: omitted > 0,
    truncatedCount: shown.filter((item) => item.truncated).length,
  };
}

function hostOf(store: DeskStore, connectionId: string | null): string | null {
  if (!connectionId) return null;
  const name = store.getConnection(connectionId)?.name ?? "";
  return name.length > 0 ? name : null;
}

function commentOrigin(store: DeskStore, stageRunId: string | null): { paseoAgentId: string | null; hostName: string | null } {
  if (!stageRunId) return { paseoAgentId: null, hostName: null };
  const run = store.getStageRun(stageRunId);
  if (!run) return { paseoAgentId: null, hostName: null };
  return { paseoAgentId: run.paseo_agent_id, hostName: hostOf(store, run.connection_id) };
}

function commentView(store: DeskStore, row: CommentRow, full: boolean) {
  const origin = commentOrigin(store, row.stage_run_id);
  const preview = full ? { text: row.body, truncated: false, length: row.body.length } : previewText(row.body);
  return {
    ...presentComment({ ...row, body: preview.text }),
    truncated: preview.truncated,
    bodyLength: preview.length,
    paseoAgentId: origin.paseoAgentId,
    hostName: origin.hostName,
  };
}

function fieldPreview(value: string | null, full: boolean): { text: string | null; truncated: boolean; length: number | null } {
  if (value == null) return { text: null, truncated: false, length: null };
  if (full) return { text: value, truncated: false, length: value.length };
  const preview = previewText(value);
  return { text: preview.text, truncated: preview.truncated, length: preview.length };
}

function runView(store: DeskStore, row: StageRunRow, full: boolean) {
  const summary = fieldPreview(row.delivery_summary, full);
  const error = fieldPreview(row.error, full);
  const last = fieldPreview(row.last_message, full);
  return {
    ...presentStageRun(row),
    deliverySummary: summary.text,
    error: error.text,
    lastMessage: last.text,
    truncated: summary.truncated || error.truncated || last.truncated,
    deliverySummaryLength: summary.length,
    errorLength: error.length,
    lastMessageLength: last.length,
    hostName: hostOf(store, row.connection_id),
  };
}

function namedRun(store: DeskStore, row: StageRunRow, full: boolean) {
  const stage = store.getTaskStage(row.task_stage_id);
  return { ...runView(store, row, full), stageName: stage?.name ?? row.task_stage_id };
}

function historyLimit(value: unknown): number {
  if (value === undefined) return PROMPT_HISTORY_LIMIT;
  if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 100) return value;
  if (typeof value === "string" && /^(?:[1-9]\d?|100)$/.test(value)) return Number(value);
  throw new HttpError(400, "bad_field", "limit 必须是 1 到 100 的整数。");
}

function historyFull(value: unknown): boolean {
  if (value === undefined || value === null || value === "" || value === false || value === "false" || value === "0") return false;
  if (value === true || value === "true" || value === "1") return true;
  throw new HttpError(400, "bad_field", "full 必须是布尔值。");
}

function optionalId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) throw new HttpError(400, "bad_field", "id 不能为空。");
  return value.trim();
}

function text(value: unknown, label: string, min: number, max: number): string {
  if (typeof value !== "string") throw new HttpError(400, "bad_field", `${label}需要是文字。`);
  const trimmed = value.trim();
  if (trimmed.length < min) throw new HttpError(400, "bad_field", `${label}不能为空。`);
  if (trimmed.length > max) throw new HttpError(400, "bad_field", `${label}太长。`);
  return trimmed;
}
