import { createHash } from "node:crypto";
import type { NormalizedAgent } from "@shared/dto/connection.js";
import type { InboxItemDto } from "@shared/dto/inbox.js";
import type {
  SessionWatchAttentionSnapshotDto,
  SessionWatchPendingKind,
  SessionWatchTaskProgressDto,
} from "@shared/dto/session-watches.js";
import { redactSensitiveText } from "../redact.js";
import type { FolioStore } from "../store/index.js";
import type { TaskRow } from "../store/tasks.js";
import { evaluateTaskInboxForRow, type EvaluatedTaskInbox } from "./inbox.js";
import { commandFailureKind } from "./ports/paseo-helpers.js";
import { isTaskClosed } from "./task-closure.js";

export const FOLIO_STAGE_LABELS = [
  "folio.task_id",
  "folio.run_id",
  "folio.stage_id",
  "folio.spawn_nonce",
] as const;

const ATTENTION_LABELS_ZH: Record<InboxItemDto["reason"], string> = {
  permission: "权限确认",
  paseo_unreachable: "Paseo 断联待查",
  upstream_closed: "上游任务已关闭",
  stage_wait_blocked: "阶段等待受阻",
  blocked: "任务受阻",
  workflow_failed: "流程失败",
  execution_error: "执行报错",
  runtime_interrupted: "运行中断",
  needs_check: "结果待核查",
  awaiting_delivery: "待补交付",
  stage_timeout: "阶段运行超时",
  awaiting_review: "等待人工审阅/拍板",
};

const LEGACY_HUMAN_REASONS = new Set<InboxItemDto["reason"]>([
  "awaiting_review",
  "awaiting_delivery",
  "needs_check",
  "permission",
]);

const LEGACY_HUMAN_SUBSTRINGS: Record<string, readonly string[]> = {
  awaiting_review: ["awaiting_review", "等待审查/拍板", "等待人工处理"],
  awaiting_delivery: ["awaiting_delivery", "待补交付"],
  needs_check: ["needs_check", "待核查"],
  permission: ["permission", "权限阻塞"],
};

const MAX_TITLE_CHARS = 160;
const MAX_SUMMARY_CHARS = 360;
const MAX_MESSAGE_CHARS = 1500;

export function hasFolioStageLabel(labels: Readonly<Record<string, string | undefined>> | null | undefined): boolean {
  if (!labels) return false;
  for (const key of FOLIO_STAGE_LABELS) {
    const value = labels[key];
    if (typeof value === "string" && value.trim().length > 0) return true;
  }
  return false;
}

export function classifyAgentEligibility(
  agent: NormalizedAgent | null,
  expectedAgentId: string,
  isBoundToStageRun: boolean,
): "eligible" | "missing" | "archived" | "ineligible" {
  if (!agent || agent.id !== expectedAgentId) return "missing";
  if (agent.archivedAt !== null && agent.archivedAt !== undefined && String(agent.archivedAt).trim() !== "") {
    return "archived";
  }
  if (agent.background === true || hasFolioStageLabel(agent.labels) || isBoundToStageRun) {
    return "ineligible";
  }
  return "eligible";
}

export function taskDirectUrl(baseUrl: string, taskId: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, "");
  const path = `/tasks/${encodeURIComponent(taskId)}`;
  return clean ? `${clean}${path}` : path;
}

export function taskTerminalOutcome(task: Pick<TaskRow, "status" | "workflow_state" | "closed_at">): "completed" | "closed" | null {
  if (isTaskClosed(task)) return "closed";
  if (task.status === "done" || task.workflow_state === "completed") return "completed";
  return null;
}

export function terminalCycleKey(outcome: "completed" | "closed"): string {
  return `terminal|${outcome}`;
}

export function canonicalPayloadHash(text: string): string {
  return createHash("sha256").update(text.trim(), "utf8").digest("hex");
}

export function sessionWatchMessageIdV2(input: {
  headId: string;
  kind: SessionWatchPendingKind;
  eventSeq: number;
  payloadHash: string;
}): string {
  return `folio-watch:v2:${input.headId}:${input.kind}:s${input.eventSeq}:${input.payloadHash.slice(0, 10)}`;
}

export function sessionWatchMessageId(input: {
  watchId: string;
  watchGeneration: number;
  kind: SessionWatchPendingKind;
  round: number;
  eventSeq: number;
  cycleKey: string;
}): string {
  const digest = createHash("sha256").update(input.cycleKey).digest("hex").slice(0, 10);
  return `folio-watch:${input.watchId}:g${input.watchGeneration}:${input.kind}:r${input.round}:s${input.eventSeq}:${digest}`;
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function legacyHumanWakeId(input: {
  taskId: string;
  paseoAgentId: string;
  episode: number;
  stageId: string | null;
  stageName: string | null;
  runId: string | null;
  reason: InboxItemDto["reason"];
}): string {
  const stagePart = input.stageId?.trim() || input.stageName?.trim() || "-";
  const runPart = input.runId?.trim() || "-";
  const kind = input.reason;
  const key = `${stagePart}|${runPart}|${kind}|${kind}`;
  return `folio-wake-human:${input.taskId.trim()}:${input.paseoAgentId.trim()}:e${input.episode}-${fnv1aHex(key)}`;
}

/**
 * Returns the coordinated legacy wake message ID when Folio can share Paseo's
 * receipt/queue dedup key with the legacy plugin for this event, or null when
 * Folio's unique `folio-watch:...` ID should be used directly.
 */
export function coordinatedWatchMessageId(input: {
  taskId: string;
  paseoAgentId: string;
  kind: SessionWatchPendingKind;
  reason: string | null;
  round: number;
  status?: string | null;
  workflowState?: string | null;
  stageId?: string | null;
  stageName?: string | null;
  runId?: string | null;
}): string | null {
  const cleanTask = input.taskId.trim();
  const cleanAgent = input.paseoAgentId.trim();
  if (input.kind === "completed" || input.kind === "closed") {
    return `folio-wake:${cleanTask}:${cleanAgent}`;
  }
  if (
    input.reason === "blocked"
    || input.reason === "workflow_failed"
    || input.workflowState === "blocked"
    || input.status === "blocked"
  ) {
    return `folio-wake:${cleanTask}:${cleanAgent}`;
  }
  if (input.round === 1 && input.reason && LEGACY_HUMAN_REASONS.has(input.reason as InboxItemDto["reason"])) {
    return legacyHumanWakeId({
      taskId: cleanTask,
      paseoAgentId: cleanAgent,
      episode: 1,
      stageId: input.stageId ?? null,
      stageName: input.stageName ?? null,
      runId: input.runId ?? null,
      reason: input.reason as InboxItemDto["reason"],
    });
  }
  return null;
}

export function isCoordinatedLegacyMessageId(messageId: string): boolean {
  return messageId.startsWith("folio-wake:") || messageId.startsWith("folio-wake-human:");
}

export function legacyWakeCheckSpec(input: {
  taskId: string;
  paseoAgentId: string;
  kind: SessionWatchPendingKind;
  reason: string | null;
}): {
  expectedTextPrefixes: string[];
  legacyExactIds: string[];
  legacyExactTextPrefixes: string[];
  legacyPrefixes: string[];
  legacyPrefixTextPrefixes: string[];
  legacyPrefixAnySubstrings?: readonly string[];
} {
  const cleanTask = input.taskId.trim();
  const cleanAgent = input.paseoAgentId.trim();
  const wakeId = `folio-wake:${cleanTask}:${cleanAgent}`;
  if (input.kind === "completed") {
    return {
      expectedTextPrefixes: ["[Folio 任务提醒] 任务已完成", "[Folio 任务已完成]"],
      legacyExactIds: [wakeId],
      legacyExactTextPrefixes: ["[Folio 任务已完成]"],
      legacyPrefixes: [],
      legacyPrefixTextPrefixes: [],
    };
  }
  if (input.kind === "closed") {
    return {
      expectedTextPrefixes: ["[Folio 任务提醒] 任务已关闭", "[Folio 任务已关闭]"],
      legacyExactIds: [wakeId],
      legacyExactTextPrefixes: ["[Folio 任务已关闭]"],
      legacyPrefixes: [],
      legacyPrefixTextPrefixes: [],
    };
  }
  if (input.reason === "blocked") {
    return {
      expectedTextPrefixes: ["[Folio 任务提醒] 需要处理（任务受阻）", "[Folio 任务已阻塞]"],
      legacyExactIds: [wakeId],
      legacyExactTextPrefixes: ["[Folio 任务已阻塞]"],
      legacyPrefixes: [],
      legacyPrefixTextPrefixes: [],
    };
  }
  if (input.reason === "workflow_failed") {
    return {
      expectedTextPrefixes: ["[Folio 任务提醒] 需要处理（流程失败）", "[Folio 任务已失败]"],
      legacyExactIds: [wakeId],
      legacyExactTextPrefixes: ["[Folio 任务已失败]"],
      legacyPrefixes: [],
      legacyPrefixTextPrefixes: [],
    };
  }
  if (input.reason === "permission") {
    return {
      expectedTextPrefixes: ["[Folio 任务提醒] 需要处理（权限确认）", "[Folio 任务已阻塞]", "[Folio 任务等待人工]"],
      legacyExactIds: [wakeId],
      legacyExactTextPrefixes: ["[Folio 任务已阻塞]"],
      legacyPrefixes: [`folio-wake-human:${cleanTask}:${cleanAgent}:`],
      legacyPrefixTextPrefixes: ["[Folio 任务等待人工]"],
      legacyPrefixAnySubstrings: LEGACY_HUMAN_SUBSTRINGS.permission,
    };
  }
  if (input.reason && LEGACY_HUMAN_REASONS.has(input.reason as InboxItemDto["reason"])) {
    const label = ATTENTION_LABELS_ZH[input.reason as InboxItemDto["reason"]] ?? input.reason;
    return {
      expectedTextPrefixes: [`[Folio 任务提醒] 需要处理（${label}）`, "[Folio 任务等待人工]"],
      legacyExactIds: [],
      legacyExactTextPrefixes: [],
      legacyPrefixes: [`folio-wake-human:${cleanTask}:${cleanAgent}:`],
      legacyPrefixTextPrefixes: ["[Folio 任务等待人工]"],
      legacyPrefixAnySubstrings: LEGACY_HUMAN_SUBSTRINGS[input.reason],
    };
  }
  return {
    expectedTextPrefixes: ["[Folio 任务提醒]"],
    legacyExactIds: [],
    legacyExactTextPrefixes: [],
    legacyPrefixes: [],
    legacyPrefixTextPrefixes: [],
  };
}

function sanitizeLine(value: string, maxChars: number, knownSecrets: readonly string[]): string {
  const redacted = redactSensitiveText(value, knownSecrets).replace(/\s+/g, " ").trim();
  if (redacted.length <= maxChars) return redacted;
  return `${redacted.slice(0, Math.max(1, maxChars - 1))}…`;
}

function latestCompletionSummary(store: FolioStore, task: TaskRow): string | null {
  const runs = store.runs.listStageRuns(task.id);
  for (let index = runs.length - 1; index >= 0; index -= 1) {
    const run = runs[index];
    if (!run || run.status !== "delivered") continue;
    const summary = run.delivery_summary?.trim();
    if (summary) return summary;
  }
  const deliveredEvent = store.db.prepare(
    `SELECT payload_json FROM task_events
     WHERE task_id = ? AND type = 'stage.delivered'
     ORDER BY seq DESC
     LIMIT 1`,
  ).get(task.id) as { payload_json: string } | undefined;
  if (deliveredEvent?.payload_json) {
    try {
      const parsed = JSON.parse(deliveredEvent.payload_json) as { summary?: unknown };
      if (typeof parsed.summary === "string" && parsed.summary.trim()) {
        return parsed.summary.trim();
      }
    } catch {
      /* ignore malformed payload */
    }
  }
  return null;
}

export function buildTaskProgressSnapshot(
  store: FolioStore,
  task: TaskRow,
  baseUrl: string,
  knownSecrets: readonly string[] = [],
  preEvaluated?: EvaluatedTaskInbox | null,
): {
  progress: SessionWatchTaskProgressDto;
  evaluated: EvaluatedTaskInbox | null;
  outcome: "completed" | "closed" | null;
} {
  const outcome = taskTerminalOutcome(task);
  const evaluated = outcome ? null : (preEvaluated !== undefined ? preEvaluated : evaluateTaskInboxForRow(store, task));
  const project = store.tasks.getProject(task.project_id);
  const projectName = sanitizeLine(project?.name ?? task.project_id, 80, knownSecrets);
  const stage = task.current_stage_id ? store.workflow.getTaskStage(task.current_stage_id) : null;
  const stageName = stage?.name ? sanitizeLine(stage.name, 80, knownSecrets) : null;
  const title = sanitizeLine(task.title, MAX_TITLE_CHARS, knownSecrets);
  const taskUrl = taskDirectUrl(baseUrl, task.id);

  let attention: SessionWatchAttentionSnapshotDto | null = null;
  let summary: string;
  if (outcome === "completed") {
    const rawResult = latestCompletionSummary(store, task);
    const cleanResult = rawResult ? sanitizeLine(rawResult, MAX_SUMMARY_CHARS, knownSecrets) : "";
    summary = cleanResult ? `任务已完成：${cleanResult}` : "任务已完成。";
  } else if (outcome === "closed") {
    const closeReason = task.close_reason?.trim()
      ? sanitizeLine(task.close_reason, MAX_SUMMARY_CHARS, knownSecrets)
      : "";
    summary = closeReason ? `任务已关闭：${closeReason}` : "任务已关闭。";
  } else if (evaluated) {
    const reason = evaluated.chosen.reason;
    const detail = sanitizeLine(evaluated.chosen.detail["zh-CN"], MAX_SUMMARY_CHARS, knownSecrets);
    attention = {
      reason,
      summary: detail,
      stageId: evaluated.stage?.id ?? task.current_stage_id ?? null,
      stageName: evaluated.stage?.name ? sanitizeLine(evaluated.stage.name, 80, knownSecrets) : stageName,
      runId: evaluated.currentRun?.id ?? task.current_run_id ?? null,
    };
    summary = `${ATTENTION_LABELS_ZH[reason] ?? reason}：${detail}`;
  } else {
    summary = describeNormalProgress(task.status, task.workflow_state, stageName);
  }

  return {
    progress: {
      taskId: task.id,
      title,
      projectId: task.project_id,
      projectName,
      status: task.status,
      workflowState: task.workflow_state,
      stageId: task.current_stage_id,
      stageName,
      stageKind: stage?.kind ?? null,
      currentRunId: task.current_run_id,
      outcome,
      needsAttention: attention !== null,
      attention,
      summary,
      taskUrl,
      updatedAt: task.updated_at,
    },
    evaluated,
    outcome,
  };
}

function describeNormalProgress(status: string, workflowState: string, stageName: string | null): string {
  const stagePart = stageName ? `（当前阶段：${stageName}）` : "";
  if (workflowState === "waiting_slot") return `任务正在排队等待执行槽位${stagePart}。`;
  if (workflowState === "waiting_timer") return `任务正在定时等待${stagePart}。`;
  if (workflowState === "waiting_dependencies") return `任务正在等待前置依赖或事件条件${stagePart}。`;
  if (workflowState === "running" || status === "in_progress") return `任务正在执行中${stagePart}。`;
  return `任务尚未启动或处于空闲状态${stagePart}。`;
}

export function buildWatchNotificationMessage(input: {
  kind: SessionWatchPendingKind;
  progress: SessionWatchTaskProgressDto;
  knownSecrets: readonly string[];
}): string {
  const { kind, progress, knownSecrets } = input;
  const heading = kind === "completed"
    ? "[Folio 任务提醒] 任务已完成"
    : kind === "closed"
      ? "[Folio 任务提醒] 任务已关闭"
      : `[Folio 任务提醒] 需要处理（${progress.attention ? (ATTENTION_LABELS_ZH[progress.attention.reason] ?? progress.attention.reason) : "待处理"}）`;

  const stageLabel = progress.stageName ?? progress.attention?.stageName ?? null;
  const lines = [
    heading,
    `任务编号：${progress.taskId}`,
    `标题：${progress.title}`,
    `项目：${progress.projectName}`,
    stageLabel ? `当前阶段：${stageLabel}` : "",
    `状态摘要：${progress.summary}`,
    `直达入口：${progress.taskUrl}`,
    "说明：此消息仅同步任务进展，不修改任务或授予审批、发布、执行权限。",
  ].filter(Boolean);

  const joined = redactSensitiveText(lines.join("\n"), knownSecrets);
  if (joined.length <= MAX_MESSAGE_CHARS) return joined;
  return `${joined.slice(0, MAX_MESSAGE_CHARS - 1)}…`;
}

export function classifySendFailure(error: unknown): "archived" | "missing" | "key_conflict" | "not_sent" | "rejected" | "unknown" {
  const message = error instanceof Error ? error.message : String(error ?? "");
  const code = error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
    ? (error as { code: string }).code.toLowerCase()
    : "";
  const lower = message.toLowerCase();
  if (lower.includes("agent_request_key_conflict") || code.includes("key_conflict") || lower.includes("key conflict")) {
    return "key_conflict";
  }
  if (lower.includes("archived") || lower.includes("已归档")) return "archived";
  if (
    lower.includes("not found")
    || lower.includes("unknown agent")
    || lower.includes("no such agent")
    || lower.includes("does not exist")
    || lower.includes("找不到")
    || lower.includes("不存在")
  ) {
    return "missing";
  }
  const kind = commandFailureKind(error);
  if (kind === "not_sent") return "not_sent";
  if (kind === "rejected") return "rejected";
  return "unknown";
}
