import { randomBytes } from "node:crypto";
import type { TokenPermission } from "@shared/token-permissions.js";
import type { SetupProposalStatus } from "@shared/vocab.js";
import type { StageConcurrencyFields } from "@shared/stage-concurrency.js";
import type { AcceptanceAction } from "@shared/dto/task.js";
import type { ModelCandidate } from "@shared/dto/connection.js";
import { hashToken, newId } from "../../crypto.js";
import type { FolioStore } from "../../store/index.js";
import type { TaskStageRow } from "../../store/workflow.js";
import { isUnreconciledRun, type StageRunRow } from "../../store/stage-runs.js";
import type { ProjectRow, TaskLinkRow, TaskRow } from "../../store/tasks.js";
import { httpError } from "../../errors.js";
import { redactSensitiveText } from "../../redact.js";
import type { StageEnvGap } from "../../stage-env.js";
import { sameEndpoint } from "../ports/paseo-helpers.js";
import { isTaskClosed } from "../task-closure.js";

/** What entering a stage produced: a parked human/delay run, a live agent run, or a queued wait. */
export type StageMaterial = {
  kind: "human" | "agent" | "delay" | "queued";
  run: StageRunRow;
  token: string;
};

export const OPEN_RUN_STATUS: Record<string, true> = {
  starting: true,
  running: true,
  waiting_human: true,
  waiting_timer: true,
  awaiting_delivery: true,
};
const ADVANCEABLE_CLOSE: Record<string, true> = {
  running: true,
  waiting_human: true,
  waiting_timer: true,
  awaiting_delivery: true,
};

export function stageLimitOf(stage: Pick<TaskStageRow, "id" | "kind" | "source_stage_id" | "max_concurrency" | "concurrency_key">): StageConcurrencyFields {
  return {
    kind: stage.kind,
    id: stage.id,
    sourceStageId: stage.source_stage_id,
    maxConcurrency: stage.max_concurrency,
    concurrencyKey: stage.concurrency_key,
  };
}

export function occupiesProjectSlot(store: FolioStore, task: TaskRow): boolean {
  const current = task.current_run_id ? store.runs.getStageRun(task.current_run_id) : null;
  if (current && isUnreconciledRun(current) && !current.paseo_agent_id) return false;
  if (task.workflow_state === "running") return true;
  return task.workflow_state === "blocked" && current != null && (current.status === "running" || current.status === "starting");
}

export function occupiesStageBucket(store: FolioStore, task: TaskRow, stage: TaskStageRow | null): boolean {
  if (occupiesProjectSlot(store, task)) return true;
  if (task.workflow_state !== "awaiting_delivery" || !stage || stage.kind !== "agent") return false;
  if (!stage.concurrency_key?.trim() || !task.current_run_id) return false;
  const current = store.runs.getStageRun(task.current_run_id);
  return current != null && current.status === "awaiting_delivery" && current.auto_reject_parked === 0;
}
export const TERMINAL_RUN_STATUS: Record<string, true> = {
  delivered: true,
  rejected: true,
  error: true,
  canceled: true,
};
export const UNRECONCILED_SPAWN_KIND = "spawn_unreconciled";
export const MAX_CREATE_RETRIES = 2;
export const RETARGETED_RUN = "连接端点已变更，无法继续这次运行。";

export function stagePromptRecord(prompt: string): string {
  return prompt.trim() === "" ? "" : prompt;
}
export const STAGE_FIRST_READ = 'First read this task\'s compact stage context from Folio (get_task_context, mode: "stage"), then follow its instructions to complete the current stage.';

export function appendStageInstructions(lead: string, promptTemplate: string): string {
  if (promptTemplate.trim() === "") return lead;
  return `${lead}\n\nStage instructions:\n${promptTemplate}`;
}
export const UNRECONCILED_UNSUPPORTED_BODY = "宿主不支持创建账本核查，未能自动重试。请先在 Paseo 核实远端是否已启动；如确认远端未启动，可打回重做。";
export const UNRECONCILED_UNKNOWN_OUTCOME_BODY = "远端创建结果未知，未能自动重试。请先在 Paseo 核实远端是否已启动；如确认远端未启动，可打回重做。";
export const CREATE_RETRY_EXHAUSTED = "创建在途多次断连，远端确认仍未受理，已停止自动重试。";

export function workspaceLost(reason: string): boolean {
  return /(?:workspace|worktree).*?(?:not found|not active|archived|missing|unavailable|no available directory|does not exist)|(?:工作区|工作树).*(?:不存在|已归档|不可用)/i.test(reason);
}

export function isSetupProposalOpenStatus(status: SetupProposalStatus | null | undefined): boolean {
  return status === "pending_confirmation" || status === "partial_failed" || status === "applying";
}

function setupProposalStillOpen(store: FolioStore, taskId: string): boolean {
  return isSetupProposalOpenStatus(store.setupProposals.latestSetupProposal(taskId)?.status);
}

export function assertSetupProposalSettled(store: FolioStore, taskId: string): void {
  if (!setupProposalStillOpen(store, taskId)) return;
  throw httpError(409, "setup_proposal_open", "workflow.setup_proposal_open");
}

export function hasPendingReviewBrief(store: FolioStore, taskId: string, stageId?: string | null): boolean {
  return Boolean(store.reviewBriefs?.getPendingBriefForTask(taskId, stageId));
}

export function assertNoBlockingReviewBrief(
  store: FolioStore,
  taskId: string,
  stageId?: string | null,
  options?: { blockRevisionRequested?: boolean },
): void {
  const brief = store.reviewBriefs?.getBlockingBriefForTask(taskId, stageId);
  if (!brief) return;
  if (brief.status === "pending_review") {
    throw httpError(409, "review_brief_pending", "review_brief.pending");
  }
  if (options?.blockRevisionRequested !== false && brief.status === "revision_requested") {
    throw httpError(409, "review_brief_revision_required", "review_brief.revision_required");
  }
}

export function assertStageDecisionGates(store: FolioStore, taskId: string, stageId?: string | null): void {
  assertSetupProposalSettled(store, taskId);
  assertNoBlockingReviewBrief(store, taskId, stageId);
}

export type WorkflowActor = {
  kind: "human" | "agent" | "system";
  name: string;
  stageRunId?: string;
  tokenId?: string;
  allowHumanStage?: boolean;
  allowWorkflowAdmin?: boolean;
  allowTasksAccept?: boolean;
  allowBriefsDecide?: boolean;
  tokenPermissions?: ReadonlySet<TokenPermission>;
};

type WorkflowClose =
  | { kind: "ready"; stage: TaskStageRow; run: StageRunRow | null }
  | { kind: "stages_open" | "workflow_blocked" };

export function canAcceptUnstagedTask(task: TaskRow): boolean {
  return task.status === "awaiting_review";
}

export function humanAcceptanceAction(
  store: FolioStore,
  task: TaskRow,
  stages: readonly TaskStageRow[],
  currentRun: StageRunRow | null,
): AcceptanceAction | null {
  if (isTaskClosed(task)) return null;
  if (setupProposalStillOpen(store, task.id)) return null;
  if (store.reviewBriefs.getBlockingBriefForTask(task.id, task.current_stage_id)) return null;
  if (stages.length === 0) {
    return canAcceptUnstagedTask(task) ? { kind: "accept_task", stageId: null, expectedRunId: null } : null;
  }
  if (workflowAlreadyDone(task)) return null;
  const close = resolveWorkflowClose(store, task, stages, { currentRun });
  if (close.kind !== "ready") return null;
  return close.run
    ? { kind: "approve_final_stage", stageId: close.stage.id, expectedRunId: close.run.id }
    : { kind: "accept_task", stageId: close.stage.id, expectedRunId: task.current_run_id ?? null };
}

export function workflowAlreadyDone(task: Pick<TaskRow, "status" | "workflow_state">): boolean {
  return task.status === "done" || task.workflow_state === "completed";
}

export function resolveWorkflowClose(
  store: FolioStore,
  task: TaskRow,
  stages: readonly TaskStageRow[],
  input: { currentRun?: StageRunRow | null; stageRunId?: string; actor?: WorkflowActor },
): WorkflowClose {
  const last = stages.at(-1);
  if (!last || stages.slice(0, -1).some((stage) => stage.status !== "delivered" && stage.status !== "skipped")) {
    return { kind: "stages_open" };
  }
  // 末段交付后，历史任务可能保留旧运行指针。只有结单同时交付时才要求指针指向开放运行。
  if (last.status === "delivered") {
    if (workflowCloseBlocked(store, task)) return { kind: "workflow_blocked" };
    return { kind: "ready", stage: last, run: null };
  }
  if (!task.current_run_id || task.current_stage_id !== last.id) return { kind: "stages_open" };
  const run = input.currentRun === undefined ? store.runs.getStageRun(task.current_run_id) : input.currentRun;
  if (
    !run
    || run.id !== task.current_run_id
    || run.task_id !== task.id
    || run.task_stage_id !== last.id
    || OPEN_RUN_STATUS[run.status] !== true
    || (input.stageRunId !== undefined && input.stageRunId !== run.id)
  ) {
    return { kind: "stages_open" };
  }
  const ownOutageDelivery = ownUnreachableRun(run, input.actor) && !store.collaboration.humanBlockMarked(task.id);
  if (!ownOutageDelivery && workflowCloseBlocked(store, task, run)) return { kind: "workflow_blocked" };
  if (!ownOutageDelivery && ADVANCEABLE_CLOSE[task.workflow_state] !== true) return { kind: "stages_open" };
  return { kind: "ready", stage: last, run };
}

export function workflowCloseBlocked(
  store: FolioStore,
  task: Pick<TaskRow, "status" | "workflow_state">,
  openRun?: StageRunRow,
): boolean {
  return Boolean(openRun?.paseo_unreachable_at) || task.status === "blocked"
    || task.workflow_state === "blocked"
    || task.workflow_state === "failed"
    || (openRun !== undefined && observedPermissions(store, openRun).length > 0);
}

export function ownUnreachableRun(run: StageRunRow, actor?: WorkflowActor): boolean {
  return Boolean(run.paseo_unreachable_at && actor?.kind === "agent" && actor.stageRunId === run.id && actor.tokenId && !actor.allowWorkflowAdmin);
}

export function parsePendingPermissionTitles(payloadJson: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadJson);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];
  if (!("pendingPermissions" in parsed)) return [];
  const permissions = parsed.pendingPermissions;
  if (!Array.isArray(permissions)) return [];
  const titles: string[] = [];
  for (const item of permissions) {
    if (!item || typeof item !== "object") continue;
    const title = "title" in item && typeof item.title === "string" ? item.title : "";
    titles.push(title);
  }
  return titles;
}

export function observedPermissions(store: FolioStore, run: StageRunRow): string[] {
  if (!run.connection_id || !run.paseo_agent_id) return [];
  if (!sameEndpoint(run, store.connections.getConnection(run.connection_id))) return [];
  const row = store.connections.getObservation(run.connection_id, run.paseo_agent_id);
  if (!row) return [];
  return parsePendingPermissionTitles(row.payload_json);
}

type StageWakeInput = {
  delay_seconds: number | null;
  wait_until: string | null;
  wait_until_time: string | null;
  wait_timezone: string | null;
};

export function computeStageWakeAt(stage: StageWakeInput, nowDate: Date): string {
  if (stage.delay_seconds != null) return new Date(nowDate.getTime() + stage.delay_seconds * 1000).toISOString();
  if (stage.wait_until) return new Date(stage.wait_until).toISOString();
  if (stage.wait_until_time) return nextDailyInstant(stage.wait_until_time, stage.wait_timezone || "Asia/Shanghai", nowDate).toISOString();
  throw new Error("定时阶段缺少等待配置。");
}

export type BlockSatisfiedLookup = {
  getTask(taskId: string): Pick<TaskRow, "id" | "status"> | null;
  getActiveTaskStage(stageId: string): Pick<TaskStageRow, "id" | "task_id" | "status" | "archived_at"> | null;
};

export function isBlockSatisfied(store: FolioStore, link: TaskLinkRow, lookup?: BlockSatisfiedLookup): boolean {
  if (link.relation !== "blocks") return true;
  const source = lookup ? lookup.getTask(link.source_task_id) : store.tasks.getTask(link.source_task_id);
  if (!source) return true;
  if (source.status === "done") return true;
  if (!link.unlock_stage_id) return false;
  const stage = lookup ? lookup.getActiveTaskStage(link.unlock_stage_id) : store.workflow.getActiveTaskStage(link.unlock_stage_id);
  return stage?.task_id === source.id && stage.status === "delivered";
}

export function closedUpstreamTasks(store: FolioStore, taskId: string): TaskRow[] {
  const sources = new Map<string, TaskRow>();
  for (const link of store.tasks.listTaskLinks(taskId)) {
    if (link.target_task_id !== taskId || isBlockSatisfied(store, link)) continue;
    const source = store.tasks.getTask(link.source_task_id);
    if (source && isTaskClosed(source)) sources.set(source.id, source);
  }
  return [...sources.values()];
}

export function blocksWouldCycle(store: FolioStore, sourceId: string, targetId: string, ignoreLinkId?: string): boolean {
  const next = new Map<string, string[]>();
  const add = (from: string, to: string) => {
    const list = next.get(from) ?? [];
    list.push(to);
    next.set(from, list);
  };
  for (const link of store.tasks.listBlockLinks()) {
    if (link.id === ignoreLinkId) continue;
    add(link.source_task_id, link.target_task_id);
  }
  for (const edge of store.workflow.listActiveWaitEdges()) add(edge.upstreamId, edge.downstreamId);
  add(sourceId, targetId);
  const seen = new Set<string>();
  const stack = [targetId];
  while (stack.length > 0) {
    const id = stack.pop();
    if (!id || seen.has(id)) continue;
    if (id === sourceId) return true;
    seen.add(id);
    for (const child of next.get(id) ?? []) stack.push(child);
  }
  return false;
}

type CivilDate = { year: number; month: number; day: number };

function nextDailyInstant(hhmm: string, timeZone: string, now: Date): Date {
  const match = /^(\d{2}):(\d{2})$/.exec(hhmm);
  if (!match) throw new Error("每日时刻必须是 HH:mm。");
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  let cursor = civilDate(now, timeZone);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const hits = wallClockInstants(cursor, hour, minute, timeZone);
    const next = hits.find((instant) => instant.getTime() > now.getTime());
    if (next) return next;
    cursor = addCivilDays(cursor, 1);
  }
  throw new Error("找不到下一个定时时刻。");
}

function civilDate(instant: Date, timeZone: string): CivilDate {
  const parts = zonedParts(instant, timeZone);
  return { year: parts.year, month: parts.month, day: parts.day };
}

function addCivilDays(date: CivilDate, days: number): CivilDate {
  const next = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return { year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate() };
}

function wallClockInstants(date: CivilDate, hour: number, minute: number, timeZone: string): Date[] {
  const start = Date.UTC(date.year, date.month - 1, date.day - 1, 0, 0, 0);
  const end = Date.UTC(date.year, date.month - 1, date.day + 2, 0, 0, 0);
  const offsets = new Set<number>();
  for (let ms = start; ms <= end; ms += 30 * 60 * 1000) offsets.add(zoneOffsetMs(new Date(ms), timeZone));
  const found = new Set<number>();
  for (const offset of offsets) {
    const utc = Date.UTC(date.year, date.month - 1, date.day, hour, minute, 0) - offset;
    if (matchesWall(utc, date, hour, minute, timeZone)) found.add(utc);
  }
  return [...found].sort((left, right) => left - right).map((ms) => new Date(ms));
}

function matchesWall(ms: number, date: CivilDate, hour: number, minute: number, timeZone: string): boolean {
  const parts = zonedParts(new Date(ms), timeZone);
  return parts.year === date.year && parts.month === date.month && parts.day === date.day && parts.hour === hour && parts.minute === minute && parts.second === 0;
}

function zoneOffsetMs(instant: Date, timeZone: string): number {
  const parts = zonedParts(instant, timeZone);
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return asUtc - instant.getTime();
}

function zonedParts(instant: Date, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const formatted = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(instant);
  const map: Record<string, string> = {};
  for (const part of formatted) {
    if (part.type !== "literal") map[part.type] = part.value;
  }
  let year = Number(map.year);
  let month = Number(map.month);
  let day = Number(map.day);
  let hour = Number(map.hour);
  if (hour === 24) {
    hour = 0;
    const next = addCivilDays({ year, month, day }, 1);
    year = next.year;
    month = next.month;
    day = next.day;
  }
  return { year, month, day, hour, minute: Number(map.minute), second: Number(map.second) };
}

// ---------------------------------------------------------------------------
// Pure reads and guards. These used to be private engine methods even though they
// only touch the store and the step results handed to them. They live here so the
// engine and every collaborator share one copy instead of a closure per host.

export type ExternalStartStatus = "not_requested" | "pending" | "skipped_no_template" | "launching" | "started" | "queued" | "failed";

export function classifyStart(store: FolioStore, taskId: string): { status: ExternalStartStatus; error: string | null } {
  const task = store.tasks.getTask(taskId);
  if (!task) return { status: "failed", error: "任务没有写上。" };
  if (task.status === "closed" || task.workflow_state === "closed") return { status: "failed", error: "任务已关闭。" };
  if (task.workflow_state === "waiting_slot" || task.workflow_state === "waiting_dependencies") {
    return { status: "queued", error: null };
  }
  if (task.workflow_state === "failed") {
    const run = store.runs.listStageRuns(taskId).at(-1);
    return { status: "failed", error: redactSensitiveText(run?.error ?? "流程没有启动。") };
  }
  const current = task.current_run_id ? store.runs.getStageRun(task.current_run_id) : null;
  if (current && current.kind === "agent" && current.status === "starting") {
    return { status: "launching", error: null };
  }
  return { status: "started", error: null };
}

export function candidates(stage: TaskStageRow): ModelCandidate[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stage.model_candidates_json);
  } catch {
    parsed = [];
  }
  const list = Array.isArray(parsed)
    ? parsed.flatMap((item) => {
        if (!item || typeof item !== "object") return [];
        const record = item as Record<string, unknown>;
        if (typeof record.provider !== "string" || record.provider.trim() === "") return [];
        return [{
          provider: record.provider.trim(),
          modeId: typeof record.modeId === "string" ? record.modeId : null,
          thinkingOptionId: typeof record.thinkingOptionId === "string" ? record.thinkingOptionId : null,
          ...(typeof record.fast === "boolean" ? { fast: record.fast } : {}),
        }];
      })
    : [];
  const unique = uniqueCandidates(list);
  if (unique.length > 0) return unique;
  if (!stage.provider) return [];
  return [{ provider: stage.provider, modeId: stage.mode_id, thinkingOptionId: stage.thinking_option_id }];
}

function uniqueCandidates(list: ModelCandidate[]): ModelCandidate[] {
  const seen: Record<string, true> = {};
  const unique: ModelCandidate[] = [];
  for (const item of list) {
    const key = `${item.provider}\0${item.modeId ?? ""}\0${item.thinkingOptionId ?? ""}`;
    if (seen[key]) continue;
    seen[key] = true;
    unique.push(item);
  }
  return unique;
}

export function stageEnvGaps(stage: TaskStageRow, project: ProjectRow): StageEnvGap[] {
  const gaps: StageEnvGap[] = [];
  if (!(stage.connection_id ?? project.default_connection_id ?? "").trim()) gaps.push("connection");
  if (!(stage.cwd || project.default_cwd || "").trim()) gaps.push("cwd");
  if (candidates(stage).length === 0) gaps.push("model");
  return gaps;
}

export function assertExpectedRun(task: TaskRow, expectedRunId: string | null | undefined): void {
  if (expectedRunId === undefined) {
    throw httpError(400, "expected_run_required", "task.expected_run_required");
  }
  const expected = expectedRunId === "" || expectedRunId === "none" ? null : expectedRunId;
  if ((task.current_run_id ?? null) !== expected) {
    throw httpError(409, "stale_run", "workflow.run_not_current");
  }
}

export function assertStageRunAligned(store: FolioStore, task: TaskRow, stageId: string): void {
  if (!task.current_run_id) return;
  const run = store.runs.getStageRun(task.current_run_id);
  if (!run || run.task_stage_id !== stageId) throw httpError(409, "not_current", "workflow.stage_run_misaligned");
}

export function humanBlockHeld(store: FolioStore, task: TaskRow): boolean {
  if (task.status !== "blocked") return false;
  // failed 本身只是运行失败。只有写成 failed 之前记下的人工受阻才会延续到打回重做或 start。
  if (task.workflow_state !== "blocked" && task.workflow_state !== "failed") return true;
  return store.collaboration.humanBlockMarked(task.id);
}

export function runOnCurrentEndpoint(store: FolioStore, run: StageRunRow): boolean {
  return sameEndpoint(run, run.connection_id ? store.connections.getConnection(run.connection_id) : null);
}

export function issueToken(store: FolioStore, run: StageRunRow, stage: TaskStageRow, now: string): string {
  const token = `folio_run_${randomBytes(24).toString("base64url")}`;
  store.auth.insertRunToken({
    id: newId("rtok"),
    stage_run_id: run.id,
    task_id: run.task_id,
    token_hash: hashToken(token),
    actor_name: `${stage.name} #${run.attempt}`,
    created_at: now,
    revoked_at: null,
  });
  return token;
}

export function openRuns(store: FolioStore, taskId: string): StageRunRow[] {
  return store.runs.listStageRuns(taskId).filter((run) => OPEN_RUN_STATUS[run.status] === true);
}

export function unmetBlocks(store: FolioStore, taskId: string): TaskLinkRow[] {
  return store.tasks.listBlockLinks().filter((link) => link.target_task_id === taskId && !isBlockSatisfied(store, link));
}

export function markWaiting(
  store: FolioStore,
  task: TaskRow,
  links: TaskLinkRow[],
  now: string,
  stageId?: string,
  rejectionJson?: string | null,
): void {
  const detail = links
    .map((link) => {
      const source = store.tasks.getTask(link.source_task_id);
      const stage = link.unlock_stage_id ? store.workflow.getTaskStage(link.unlock_stage_id) : null;
      return `${source?.title ?? link.source_task_id}${stage ? ` 的${stage.name}` : "完成"}`;
    })
    .join("、");
  const held = humanBlockHeld(store, task);
  const waitingStatus = task.status === "done" ? "backlog" : held ? "blocked" : stageId ? "in_progress" : task.status;
  store.tasks.updateTask(task.id, {
    workflow_state: "waiting_dependencies",
    status: waitingStatus,
    ...(stageId ? { current_stage_id: stageId, current_run_id: null } : {}),
    ...(rejectionJson !== undefined ? { pending_stage_rejection_json: rejectionJson } : {}),
    updated_at: now,
  });
  recordActivity(store, task.id, { kind: "system", name: "Folio" }, "waiting_dependencies", `等待上游：${detail}`, now);
  store.reconcileInbox?.([task.id], { now });
}

export function requireTask(store: FolioStore, taskId: string): TaskRow {
  const task = store.tasks.getTask(taskId);
  if (!task) throw httpError(404, "not_found", "task.not_found");
  return task;
}

export function recordActivity(
  store: FolioStore,
  taskId: string,
  actor: WorkflowActor,
  kind: string,
  body: string,
  at: string,
  id = newId("act"),
): string {
  store.collaboration.insertActivity({
    id,
    task_id: taskId,
    actor_type: actor.kind,
    actor_name: actor.name,
    kind,
    body,
    created_at: at,
  });
  return id;
}

export function assertCanDeliver(run: StageRunRow, actor: WorkflowActor): void {
  if (OPEN_RUN_STATUS[run.status] !== true) throw httpError(409, "not_active", "workflow.deliver_inactive_run");
  assertPaseoAction(run, actor);
  if (actor.kind === "system") {
    if (run.kind !== "delay" || run.status !== "waiting_timer") {
      throw httpError(403, "forbidden", "workflow.deliver_timer_only");
    }
    return;
  }
  if (actor.kind === "agent") {
    if (actor.stageRunId && actor.stageRunId !== run.id) {
      throw httpError(403, "forbidden", "workflow.deliver_own_run");
    }
    if (!actor.stageRunId && actor.allowWorkflowAdmin !== true) {
      throw httpError(403, "forbidden", "workflow.deliver_own_run");
    }
    if (run.kind === "delay" && actor.allowWorkflowAdmin !== true) {
      throw httpError(403, "forbidden", "workflow.deliver_timer_stage_restricted");
    }
    if (run.kind === "human_only" && actor.allowHumanStage !== true) {
      throw httpError(403, "forbidden", "workflow.deliver_human_stage_restricted");
    }
    return;
  }
  if (actor.kind !== "human") throw httpError(403, "forbidden", "workflow.deliver_forbidden");
}

export function assertPaseoAction(run: StageRunRow | null, actor: WorkflowActor): void {
  if (run?.paseo_unreachable_at && !ownUnreachableRun(run, actor)) {
    throw httpError(409, "paseo_unreachable", "paseo.unreachable");
  }
}
