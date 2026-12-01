import type { FolioActor } from "./actors.js";
import { newId } from "./crypto.js";
import type { CommentRow, DeskStore, StageRunRow, TaskRow } from "./db.js";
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
  if (actor.kind === "run") {
    if (actor.taskId !== task.id) throw new HttpError(403, "forbidden", "阶段令牌只能访问自己的任务。");
    return task;
  }
  if (actor.scope === "admin") return task;
  if (task.owner_type !== "agent" || task.owner_agent_key !== actor.agentKey) {
    throw new HttpError(403, "not_owner", "这个令牌只能读写分配给它的任务。请求体里的角色不会被采信。");
  }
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
  if (actor.scope === "task_worker") return store.listTasks({ ownerType: "agent", ownerAgentKey: actor.agentKey });
  return store.listTasks(query);
}

export function buildTaskContext(store: DeskStore, taskId: string) {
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
  if (actor.scope === "task_worker") {
    await engine.deliverStage(task.id, run.id, { kind: "agent", name: actor.name, stageRunId: run.id }, { summary, responseFinished });
    return store.getTask(task.id) ?? task;
  }
  if (run.kind === "human_only" && !actor.canApproveHumanStages) {
    throw new HttpError(403, "forbidden", "这个令牌不能代过纯人工阶段。");
  }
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
