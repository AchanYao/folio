import { randomBytes } from "node:crypto";
import { getUnattendedModeId } from "@getpaseo/protocol/provider-manifest";
import { decideModelSwitch, defaultFaultRules, matchFaultRule, type ModelSwitchDecision, type ModelSwitchSource } from "@shared/model-switch.js";
import { rejectHardLimit } from "@shared/reject-policy.js";
import { selectPendingStage } from "@shared/pending-stage.js";
import type { AcceptanceAction, AgentUsageDto, BlockedDependent, CloseRemoteNotice, CloseTaskResult, ModelCandidate, ModelSwitchEvent, ModelSwitchMode, PaseoSessionFailure } from "@shared/types.js";
import type { TaskDto } from "@shared/types.js";
import { STAGE_TIMEOUT_MAX_SECONDS, STAGE_TIMEOUT_MIN_SECONDS } from "@shared/types.js";
import { isolationGroupKey, isolationRoles } from "@shared/workspace-isolation.js";
import { stageAdmission, stageBucket, type StageConcurrencyFields } from "@shared/stage-concurrency.js";
import { hashToken, newId } from "../crypto.js";
import type { CommentRow, DeskStore, ModelRespawnHandoff, ProjectRow, StageRejection, StageRunRow, TaskLinkRow, TaskRow, TaskStageRow } from "../db.js";
import { isUnreconciledRun } from "../db.js";
import { HttpError } from "../errors.js";
import { emitFolioEvent, publishComment } from "../events/bus.js";
import type { PaseoBridge } from "../paseo/bridge.js";
import { sameEndpoint } from "../paseo/endpoint-generation.js";
import { commandFailureKind } from "../paseo/explain.js";
import { IncompleteArchiveDirectory, type CreateAgentOptions, type CreatedAgent, type CreationLedgerSnapshot, type ProviderSwitchCall, type WaitReceipt } from "../paseo/official.js";
import { WorkflowObservations, type CommandOutcome, type ObservationTarget, type ObservationTicket, type WorkflowObservation } from "../paseo/workflow-observations.js";
import { listModelSwitchCooldowns, readModelSwitchConfig, rememberModelSwitchCooldown, rememberModelSwitchEvent } from "../model-switch.js";
import { readSchedulingPolicy } from "../scheduling-settings.js";
import { redactSensitiveText } from "../redact.js";
import type { NormalizedAgent } from "@shared/types.js";
import { presentTask } from "../present.js";
import { effectiveWorktreeBase, effectiveWorktreeEnabled, type StartWorktree } from "../project-fields.js";
import { classifyStart } from "./events.js";
import { assertTaskNotClosed, isTaskClosed } from "./task-closure.js";
import { insertSpawnedChildren, parseChildTaskBody } from "./child-tasks.js";
import { buildWaitRows, parseStageWaitBody, waitResumeText } from "./stage-waits.js";
import { openUsageRange, reuseUsageBaseline, updateUsageHistory } from "./task-cost.js";
import { performAttachExternalSession, type AttachContext, type AttachSessionInput, type AttachSessionResult } from "./attach-session.js";
import { truncateUtf16 } from "./task-history.js";
import { spawnWorkspaceBinding, workspaceOriginCwd, WorkflowArchive } from "./workflow-archive.js";
import { applyWorkflowPatch, tryCompileWorkflowPatch } from "./workflow-patch.js";
import { customStartActivity, remapTemplatePatchOps, type StartCustomization } from "./task-workflow.js";
import { stageEnvMissingText, type StageEnvGap } from "../stage-env.js";
import { ensureSetupTaskEnvironment } from "./setup-task.js";

const OPEN_RUN_STATUS: Record<string, true> = {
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

function stageLimitOf(stage: Pick<TaskStageRow, "id" | "kind" | "source_stage_id" | "max_concurrency" | "concurrency_key">): StageConcurrencyFields {
  return {
    kind: stage.kind,
    id: stage.id,
    sourceStageId: stage.source_stage_id,
    maxConcurrency: stage.max_concurrency,
    concurrencyKey: stage.concurrency_key,
  };
}
const TERMINAL_RUN_STATUS: Record<string, true> = {
  delivered: true,
  rejected: true,
  error: true,
  canceled: true,
};
export const UNRECONCILED_SPAWN_KIND = "spawn_unreconciled";
const UNRECONCILED_SPAWN_BODY = "重启后暂未在 Paseo 目录找到原代理，已保留原令牌等待自动对账；如确认远端未启动，可打回重做。";
export const UNRECONCILED_UNSUPPORTED_BODY = "宿主不支持创建账本核查，未能自动重试。请先在 Paseo 核实远端是否已启动；如确认远端未启动，可打回重做。";
export const UNRECONCILED_UNKNOWN_OUTCOME_BODY = "远端创建结果未知，未能自动重试。请先在 Paseo 核实远端是否已启动；如确认远端未启动，可打回重做。";
export const CREATE_RETRY_EXHAUSTED = "创建在途多次断连，远端确认仍未受理，已停止自动重试。";
const MAX_CREATE_RETRIES = 2;
const DEFAULT_CREATE_CONFIRM_DELAYS_MS = [3_000, 10_000];
const IN_PROGRESS_PHASES: Record<string, true> = {
  accepted: true,
  workspace_ready: true,
  agent_ready: true,
  prompt_started: true,
};
const RETARGETED_RUN = "连接端点已变更，无法继续这次运行。";
const TITLE_UNITS = 180;
const SESSION_FAILURE: Record<PaseoSessionFailure, string> = {
  archived: "远端代理已归档，原会话不可继续。请打回当前或更早阶段重做。",
  missing: "远端代理已不存在，原会话不可继续。请打回当前或更早阶段重做。",
  not_resumable: "远端代理已关闭：无可用持久化会话或提供方不可用。请打回当前或更早阶段重做。",
  invalid_workspace: "原运行所在工作区无效。请先在 Paseo 恢复工作区，或检查配置后打回重做。",
};

type LedgerRead =
  | { kind: "unsupported" }
  | { kind: "absent" }
  | { kind: "in_progress" }
  | { kind: "completed"; snapshot: CreationLedgerSnapshot }
  | { kind: "failed"; snapshot: CreationLedgerSnapshot }
  | { kind: "not_live"; retargeted: boolean }
  | { kind: "unknown" };

type WorkspacePlacement =
  | { mode: "local" }
  | { mode: "branch-off" }
  | { mode: "reuse"; workspaceId: string; connectionId: string; endpointGeneration: number; plain?: true }
  | { mode: "unverified"; error: string; unreachable: boolean }
  | { mode: "fail"; error: string; workspaceInvalid?: true };

function workspaceLost(reason: string): boolean {
  return /(?:workspace|worktree).*?(?:not found|not active|archived|missing|unavailable|no available directory|does not exist)|(?:工作区|工作树).*(?:不存在|已归档|不可用)/i.test(reason);
}

function setupProposalStillOpen(store: DeskStore, taskId: string): boolean {
  const status = store.latestSetupProposal(taskId)?.status;
  return status === "pending_confirmation" || status === "partial_failed" || status === "applying";
}

function assertSetupProposalSettled(store: DeskStore, taskId: string): void {
  if (!setupProposalStillOpen(store, taskId)) return;
  throw new HttpError(409, "setup_proposal_open", "初始化方案还没处理完，不能用普通验收跳过创建。", undefined,
    "A setup proposal is still open, so the normal accept action cannot skip creation.");
}

function workspaceSpawnFields(run: StageRunRow, placement: WorkspacePlacement, nonce: string, cwd: string, recordCreation = true) {
  if (placement.mode !== "reuse" && recordCreation) return { workspace_creation_nonce: nonce, cwd };
  if (placement.mode !== "reuse") return { workspace_creation_nonce: null, cwd };
  const retainsOrigin = run.workspace_created_by_folio === 1 && run.paseo_workspace_id === placement.workspaceId
    && run.connection_id === placement.connectionId && (run.paseo_endpoint_generation ?? 0) === placement.endpointGeneration;
  return { workspace_creation_nonce: null, workspace_creation_cwd: retainsOrigin ? workspaceOriginCwd(run) : null };
}

const STAGE_TOOLS = [
  "get_task_context",
  "get_task_comments",
  "get_stage_runs",
  "get_linked_task",
  "add_comment",
  "add_artifact",
  "add_evidence",
  "deliver_stage",
] as const;

export type WorkflowActor = {
  kind: "human" | "agent" | "system";
  name: string;
  stageRunId?: string;
  tokenId?: string;
  allowHumanStage?: boolean;
  allowWorkflowAdmin?: boolean;
};

type RunResult = WaitReceipt;
type StageEnterOptions = { fromQueue?: boolean; deferRemote?: boolean; rejectionJson?: string };
type AgentNote = {
  turnId: string | null;
  updatedAt: string;
  lastError: string;
  status: string;
  permissions: number;
  candidateIndex: number;
  consumedError: string | null;
};

type TurnBaseline = {
  turnId: string | null;
  updatedAt: string;
  lastError: string | null;
  switchCount: number;
};

type SwitchMeta = {
  source: ModelSwitchSource;
  ruleId: string | null;
  ruleName: string | null;
  fromModeId: string | null;
  fromThinkingOptionId: string | null;
  toModeId: string | null;
  toThinkingOptionId: string | null;
};

type ReuseDispatch = {
  agentId: string;
  title: string | null;
  workspaceId: string | null;
  cwd: string;
  baseline: ReuseBaseline;
  usageBaseline?: AgentUsageDto | null;
  usageBaselineUpdatedAt?: string;
};

type ReuseBaseline = {
  turnId: string | null;
  messageId?: string; // set when a same-session 429 continuation replaces the initial reuse prompt
};

const reuseMessageId = (runId: string, nonce: string) => `reuse:${runId}:${nonce}`;
export { reuseMessageId };

type StageMaterial = {
  kind: "human" | "agent" | "delay" | "queued";
  run: StageRunRow;
  token: string;
};

type DeliveryFollowUp = {
  taskId: string;
  projectId: string;
  stageEvent: { stageRunId: string; summary: string; at: string } | null;
  launch: { run: StageRunRow; token: string } | null;
  dueDelayRunId: string | null;
};

type WorkflowClose =
  | { kind: "ready"; stage: TaskStageRow; run: StageRunRow | null }
  | { kind: "stages_open" | "workflow_blocked" };

export function canAcceptUnstagedTask(task: TaskRow): boolean {
  return task.status === "awaiting_review";
}

export function humanAcceptanceAction(
  store: DeskStore,
  task: TaskRow,
  stages: readonly TaskStageRow[],
  currentRun: StageRunRow | null,
): AcceptanceAction | null {
  if (isTaskClosed(task)) return null;
  if (setupProposalStillOpen(store, task.id)) return null;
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

function workflowAlreadyDone(task: TaskRow): boolean {
  return task.status === "done" || task.workflow_state === "completed";
}

function resolveWorkflowClose(
  store: DeskStore,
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
  const run = input.currentRun === undefined ? store.getStageRun(task.current_run_id) : input.currentRun;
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
  const ownOutageDelivery = ownUnreachableRun(run, input.actor) && !store.humanBlockMarked(task.id);
  if (!ownOutageDelivery && workflowCloseBlocked(store, task, run)) return { kind: "workflow_blocked" };
  if (!ownOutageDelivery && ADVANCEABLE_CLOSE[task.workflow_state] !== true) return { kind: "stages_open" };
  return { kind: "ready", stage: last, run };
}

function workflowCloseBlocked(store: DeskStore, task: TaskRow, openRun?: StageRunRow): boolean {
  return Boolean(openRun?.paseo_unreachable_at) || task.status === "blocked"
    || task.workflow_state === "blocked"
    || task.workflow_state === "failed"
    || (openRun !== undefined && observedPermissions(store, openRun).length > 0);
}

function ownUnreachableRun(run: StageRunRow, actor?: WorkflowActor): boolean {
  return Boolean(run.paseo_unreachable_at && actor?.kind === "agent" && actor.stageRunId === run.id && actor.tokenId && !actor.allowWorkflowAdmin);
}

export function observedPermissions(store: DeskStore, run: StageRunRow): string[] {
  if (!run.connection_id || !run.paseo_agent_id) return [];
  if (!sameEndpoint(run, store.getConnection(run.connection_id))) return [];
  const row = store.getObservation(run.connection_id, run.paseo_agent_id);
  if (!row) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.payload_json);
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

export function isQuotaOrRateLimitError(message: string | null | undefined): boolean {
  return matchFaultRule(message, null, defaultFaultRules()) !== null;
}

export type StageWakeInput = {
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

export function isBlockSatisfied(store: DeskStore, link: TaskLinkRow): boolean {
  if (link.relation !== "blocks") return true;
  const source = store.getTask(link.source_task_id);
  if (!source) return true;
  if (source.status === "done") return true;
  if (!link.unlock_stage_id) return false;
  const stage = store.getActiveTaskStage(link.unlock_stage_id);
  return stage?.task_id === source.id && stage.status === "delivered";
}

export function closedUpstreamTasks(store: DeskStore, taskId: string): TaskRow[] {
  const sources = new Map<string, TaskRow>();
  for (const link of store.listTaskLinks(taskId)) {
    if (link.target_task_id !== taskId || isBlockSatisfied(store, link)) continue;
    const source = store.getTask(link.source_task_id);
    if (source && isTaskClosed(source)) sources.set(source.id, source);
  }
  return [...sources.values()];
}

export function blocksWouldCycle(store: DeskStore, sourceId: string, targetId: string, ignoreLinkId?: string): boolean {
  const next = new Map<string, string[]>();
  const add = (from: string, to: string) => {
    const list = next.get(from) ?? [];
    list.push(to);
    next.set(from, list);
  };
  for (const link of store.listBlockLinks()) {
    if (link.id === ignoreLinkId) continue;
    add(link.source_task_id, link.target_task_id);
  }
  for (const edge of store.listActiveWaitEdges()) add(edge.upstreamId, edge.downstreamId);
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

export class WorkflowEngine {
  private stopped = false;
  private closed = false;
  private started = false;
  private tracked = new Set<string>();
  private launching = new Set<string>();
  private turnGeneration = new Map<string, number>();
  // One waitForFinish belongs to one Paseo turn. Ownership is only the turnId
  // already visible when that wait started (boundAtStart). A later first sighting
  // is remembered so a different turn can replace the wait; it does not make the
  // in-flight receipt belong to that turn. The old completion must not clear the
  // replacement's tracked bit or park the run.
  private watches = new Map<string, { serial: number; turnId: string | null; boundAtStart: boolean }>();
  private consumedQuota = new Set<string>();
  private missingStartProbes = new Map<string, number>();
  private chains = new Map<string, Promise<void>>();
  private agentNotes = new Map<string, AgentNote>();
  private baselines = new Map<string, TurnBaseline>();
  private unresolvedCommentProofs = new Map<string, string>();
  private observations: WorkflowObservations;
  private deferredTokens = new Map<string, string>();
  private directoryTerminal = new Map<string, string>();
  private readonly clock: () => Date;
  private readonly timerPollMs: number;
  private readonly directoryRetryMs: number;
  private readonly missingStartRetries: number;
  private readonly createConfirmDelaysMs: number[];
  private readonly createConfirms = new Map<string, { nonce: string; timer: NodeJS.Timeout }>();
  private timer: NodeJS.Timeout | undefined;
  private timerSweep: Promise<void> = Promise.resolve();
  private readyTaskIds: string[] = [];
  private batchHoldCount = new Map<string, number>();
  private deferredSlotProjects = new Set<string>();
  private batchCompetitors = new Set<string>();
  private readonly unavailablePlainWorkspaces = new Set<string>();
  private readonly archive: WorkflowArchive;

  constructor(
    private store: DeskStore,
    private bridge: PaseoBridge,
    private agentBaseUrl: string,
    private waitTimeoutMs = 10 * 60 * 1000,
    options?: { now?: () => Date; timerPollMs?: number; connectionGraceMs?: number; directoryRetryMs?: number; missingStartRetries?: number; createConfirmDelaysMs?: number[] },
  ) {
    this.clock = options?.now ?? (() => new Date());
    this.archive = new WorkflowArchive(store, bridge, () => this.stamp());
    this.timerPollMs = options?.timerPollMs ?? 15_000;
    this.directoryRetryMs = options?.directoryRetryMs ?? 25;
    this.missingStartRetries = options?.missingStartRetries ?? 2;
    this.createConfirmDelaysMs = options?.createConfirmDelaysMs?.length ? options.createConfirmDelaysMs : DEFAULT_CREATE_CONFIRM_DELAYS_MS;
    this.observations = new WorkflowObservations(bridge, (event) => this.onObservation(event));
    this.store.setKnownSecrets(() => this.bridge.knownSecrets());
    this.store.onCommit((batch) => {
      for (const taskId of batch.readyTaskIds) {
        if (!this.readyTaskIds.includes(taskId)) this.readyTaskIds.push(taskId);
      }
    });
  }

  isRunLaunching(runId: string): boolean {
    return this.launching.has(runId);
  }

  private async flushReadyWaits(): Promise<void> {
    for (;;) {
      const ids = this.readyTaskIds.splice(0);
      if (ids.length === 0) return;
      await this.wakeTasks(ids);
    }
  }

  hasPendingAgentArchive(runId: string): boolean {
    return this.archive.hasPendingAgentArchive(runId);
  }

  async start(): Promise<void> {
    if (this.started || this.closed) return;
    this.started = true;
    await this.reconcileAfterConnect();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.stopped = true;
    this.observations.close();
    this.deferredTokens.clear();
    this.archive.close();
    this.missingStartProbes.clear();
    this.clearCreateConfirms();
    clearInterval(this.timer);
    this.timer = undefined;
    await this.timerSweep;
  }

  private now(): Date {
    return this.clock();
  }

  private stamp(): string {
    return this.now().toISOString();
  }

  private freezeWorktree(task: TaskRow, worktree: StartWorktree | undefined): void {
    const project = this.store.getProject(task.project_id);
    const specified = worktree !== undefined && Object.hasOwn(worktree, "enabled");
    const enabled = !specified
      ? (task.worktree_enabled !== null ? task.worktree_enabled : (project?.worktree_enabled ?? 1))
      : worktree.enabled == null
        ? (project?.worktree_enabled ?? 1)
        : worktree.enabled;
    const base = worktree !== undefined && Object.hasOwn(worktree, "base") ? worktree.base ?? null : task.worktree_base;
    this.store.updateTask(task.id, { worktree_enabled: enabled, worktree_base: base, updated_at: this.stamp() });
  }

  async startWorkflow(taskId: string, actor: WorkflowActor, options?: { templateId?: string | null; deferRemote?: boolean; worktree?: StartWorktree; custom?: StartCustomization | null }): Promise<void> {
    if (actor.stageRunId || (actor.kind === "agent" && !actor.allowWorkflowAdmin)) {
      throw new HttpError(403, "forbidden", "当前令牌不能启动流程。");
    }
    await ensureSetupTaskEnvironment(this.store, this.bridge, taskId);
    const prepared = this.store.transaction(() => {
      const task = this.requireTask(taskId);
      assertTaskNotClosed(task);
      if (workflowAlreadyDone(task)) {
        throw new HttpError(409, "already_done", "任务已经验收。", undefined, "This task is already complete.");
      }
      const hasSnapshot = this.store.taskHasStages(taskId);
      const override = options?.templateId;
      const custom = options?.custom ?? null;
      if (custom && hasSnapshot) {
        throw new HttpError(409, "already_bound", "任务已绑定流程，不能在启动时再定制阶段。", undefined,
          "This task already has a workflow snapshot and cannot be customized at start.");
      }
      if (hasSnapshot && override && override !== task.template_id) {
        throw new HttpError(409, "already_bound", "任务已绑定流程，不能通过启动更换模板。", undefined,
          "This task already has a workflow snapshot and cannot switch templates at start.");
      }
      if (task.workflow_state === "failed") {
        throw new HttpError(409, "send_back_required", "阶段运行已失败，请打回重做。");
      }
      if (task.workflow_state !== "idle") {
        throw new HttpError(409, "workflow_busy", "流程已经启动。", undefined, "The workflow has already started.");
      }
      this.freezeWorktree(task, options?.worktree);
      if (!hasSnapshot) {
        this.bindStartingWorkflow(task, actor, override, custom);
      }
      const unmet = this.unmetBlocks(taskId);
      if (unmet.length > 0) {
        this.markWaiting(task, unmet, task.current_stage_id ?? undefined);
        return null;
      }
      const stage = this.pendingStage(task);
      if (stage?.kind === "agent" && !this.reusesExistingWorkspace(task, stage)) {
        const project = this.store.getProject(task.project_id);
        if (project) {
          const gaps = this.stageEnvGaps(stage, project);
          if (gaps.length > 0) {
            const copy = stageEnvMissingText(gaps);
            throw new HttpError(400, "stage_env_missing", copy.zh, undefined, copy.en);
          }
        }
      }
      return stage ? this.prepareStageInTx(taskId, stage.id, actor) : null;
    });
    await this.settleStageEntry(taskId, prepared, options?.deferRemote);
    await this.flushReadyWaits();
  }

  private bindStartingWorkflow(task: TaskRow, actor: WorkflowActor, override: string | null | undefined, custom: StartCustomization | null): void {
    const stamp = this.stamp();
    const actorType = actor.kind === "human" ? "human" : actor.kind === "system" ? "system" : "agent";
    if (custom?.mode === "stages") {
      this.store.insertCustomTaskStages(task.id, custom.stages, stamp);
      this.store.updateTask(task.id, { ...custom.policy, template_id: null, updated_at: stamp });
      this.store.insertActivity({
        id: newId("act"), task_id: task.id, actor_type: actorType, actor_name: actor.name, kind: "workflow_customized", created_at: stamp,
        body: customStartActivity({ mode: "stages", stageCount: this.store.listTaskStages(task.id).length, reason: custom.reason }),
      });
      return;
    }
    const templateId = override || task.template_id || this.store.getProject(task.project_id)?.default_template_id;
    if (!templateId) {
      throw new HttpError(400, "no_template", "没有可用流程模板，请先选择模板。", undefined, "No workflow template is configured. Choose a template first.");
    }
    this.store.bindTaskTemplate(task.id, templateId, stamp);
    if (custom?.mode !== "patches") return;
    const template = this.store.getWorkflowTemplate(templateId);
    const map = new Map(this.store.listTaskStages(task.id).flatMap((stage) => stage.source_stage_id ? [[stage.source_stage_id, stage.id] as const] : []));
    const ops = remapTemplatePatchOps(custom.ops, map);
    const compiled = tryCompileWorkflowPatch(this.store, task.id, ops);
    if (!compiled.ok) throw new HttpError(409, compiled.issue.code, compiled.issue.zh, undefined, compiled.issue.en);
    const body = customStartActivity({ mode: "patches", stageCount: compiled.stages.length, reason: custom.reason, templateName: template?.name });
    const applied = applyWorkflowPatch(this.store, task.id, ops, { kind: actorType, name: actor.name }, { activityBody: body, activityKind: "workflow_customized" });
    this.store.updateTask(task.id, { template_id: null, updated_at: stamp });
    if (!applied.changed) {
      this.store.insertActivity({
        id: newId("act"), task_id: task.id, actor_type: actorType, actor_name: actor.name, kind: "workflow_customized", created_at: stamp, body,
      });
    }
  }

  async attachExternalSession(taskId: string, actor: WorkflowActor, input: AttachSessionInput): Promise<AttachSessionResult> {
    if (actor.kind !== "human") {
      throw new HttpError(403, "forbidden", "只有登录的人可以把游离会话关联到阶段。", undefined,
        "Only a signed-in person can link an unmanaged session to a stage.");
    }
    const keys = [`attach-agent:${input.connectionId}:${input.agentId}`, `attach-task:${taskId}`].sort();
    const run = (index: number): Promise<AttachSessionResult> => index >= keys.length
      ? performAttachExternalSession(this.attachContext(), taskId, actor, input)
      : this.exclusive(keys[index]!, () => run(index + 1));
    return run(0);
  }

  private attachContext(): AttachContext {
    return {
      store: this.store,
      ready: (connectionId) => this.observations.ready(connectionId),
      inspect: (connectionId, agentId) => this.observations.inspect(connectionId, agentId),
      stamp: () => this.stamp(),
    };
  }

  async deliverStage(taskId: string, stageRunId: string, actor: WorkflowActor, input: { summary: string; responseFinished?: Promise<boolean> }): Promise<void> {
    const task = this.requireTask(taskId);
    assertTaskNotClosed(task);
    const run = this.store.getStageRun(stageRunId);
    if (!run || run.task_id !== taskId) throw new HttpError(404, "not_found", "阶段运行不存在。");
    if (task.current_run_id && task.current_run_id !== run.id) {
      throw new HttpError(409, "not_current", "这次运行已经不是当前阶段。");
    }
    this.assertCanDeliver(run, actor);
    const stage = this.store.getTaskStage(run.task_stage_id);
    if (!stage) throw new HttpError(404, "not_found", "阶段不存在。");
    const stages = this.store.listTaskStages(taskId);
    const next = stages.find((item) => item.position > stage.position);
    const passesHumanGate = actor.kind === "human" || (actor.allowHumanStage === true && stage.kind === "human_only");
    const canAutoComplete = !next && (passesHumanGate || stage.kind === "delay" || stage.auto_advance === 1);
    if (canAutoComplete) {
      await this.completeWorkflowTask(taskId, actor, { ...input, stageRunId: run.id });
      return;
    }
    const advance = stage.kind === "delay" ? Boolean(next) : stage.auto_advance === 1 || passesHumanGate;
    const follow = this.commitDelivery(task, run, stage, next ?? null, advance, actor, input.summary.trim());
    await this.settleDelivery(follow, true, input.responseFinished);
  }

  closePreview(task: TaskRow, runs = this.store.listStageRuns(task.id)): Pick<CloseTaskResult, "remoteNotice" | "blockedDependents"> {
    const closed = isTaskClosed(task);
    const candidates = runs.filter((run) => closed ? run.status === "canceled" && run.finished_at === task.closed_at : OPEN_RUN_STATUS[run.status]);
    return { remoteNotice: this.closeRemoteNotice(task, candidates), blockedDependents: this.blockedDependents(task.id) };
  }

  private closeRemoteNotice(task: TaskRow, runs: StageRunRow[]): CloseRemoteNotice {
    const agents = runs.filter((run) => run.kind === "agent" && (run.paseo_agent_id || run.spawn_nonce));
    const run = agents.find((row) => row.id === task.current_run_id) ?? agents.at(-1);
    return {
      hadActiveAgent: run !== undefined,
      agentId: run?.paseo_agent_id ?? null,
      hostName: run?.connection_id ? this.store.getConnection(run.connection_id)?.name ?? null : null,
      remoteStopped: false,
      workspaceArchiveOnClose: isTaskClosed(task)
        ? this.store.hasActivity(task.id, `act_close_archive_${task.id}`, "task_closed")
        : task.archive_workspace_on_workflow_complete === 1,
    };
  }

  private blockedDependents(taskId: string): BlockedDependent[] {
    return this.store.listTaskLinks(taskId).flatMap((link) => {
      if (link.source_task_id !== taskId || isBlockSatisfied(this.store, link)) return [];
      const target = this.store.getTask(link.target_task_id);
      return target ? [{ taskId: target.id, title: target.title, status: target.status, workflowState: target.workflow_state,
        unlockStageName: link.unlock_stage_id ? this.store.getTaskStage(link.unlock_stage_id)?.name ?? null : null }] : [];
    });
  }

  async closeTask(taskId: string, actor: WorkflowActor, input: Record<string, unknown>): Promise<CloseTaskResult> {
    if (actor.kind !== "human" && (actor.kind !== "agent" || actor.allowWorkflowAdmin !== true || actor.stageRunId)) {
      throw new HttpError(403, "forbidden", "只有负责人或管理令牌可以关闭任务。");
    }
    const reason = typeof input.reason === "string" ? input.reason.trim() : "";
    if (!reason || reason.length > 4000) throw new HttpError(400, "bad_field", "关闭原因须为 1–4000 字符。");
    const expected = input.expectedRunId;
    if (expected !== undefined && expected !== null && (typeof expected !== "string" || !expected.trim() || expected.length > 120)) {
      throw new HttpError(400, "bad_field", "expectedRunId 必须是运行 ID 或 null。");
    }
    const now = this.stamp();
    const result = this.store.transaction(() => {
      const task = this.requireTask(taskId);
      if (isTaskClosed(task)) throw new HttpError(409, "already_closed", "任务已关闭。");
      if (workflowAlreadyDone(task)) throw new HttpError(409, "already_done", "任务已经验收。");
      if (expected === undefined && this.store.taskHasStages(taskId)) {
        throw new HttpError(400, "expected_run_required", "请传入当前运行节点 expectedRunId 以防止并发误操作。");
      }
      if ((task.current_run_id ?? null) !== (expected ?? null)) {
        throw new HttpError(409, "stale_run", "这次运行已经不是当前阶段。");
      }
      const runs = this.store.listStageRuns(taskId).filter((run) => OPEN_RUN_STATUS[run.status]);
      const remoteNotice = this.closeRemoteNotice(task, runs);
      const blockedDependents = this.blockedDependents(taskId);
      for (const run of runs) {
        this.captureCachedUsage(run);
        this.store.updateStageRun(run.id, {
          status: "canceled", finished_at: now, updated_at: now, auto_reject_parked: 0,
          paseo_unreachable_at: null, paseo_unreachable_reason: null, pending_switch_json: null, reuse_baseline_json: null,
        });
      }
      this.store.revokeTaskRunTokens(taskId, now);
      this.store.cancelActiveStageWaits(taskId, now);
      const stage = task.current_stage_id ? this.store.getActiveTaskStage(task.current_stage_id) : null;
      if (stage?.status === "active") this.store.updateTaskStage(stage.id, { status: "skipped", updated_at: now });
      this.store.updateTask(taskId, {
        status: "closed", workflow_state: "closed", current_run_id: null, closed_at: now, closed_by: actor.name, close_reason: reason, updated_at: now,
      });
      this.store.appendTaskEvent({
        type: "task.closed",
        taskId,
        projectId: task.project_id,
        stageId: stage?.id ?? task.current_stage_id,
        stageRunId: null,
        at: now,
        payload: { closeReason: reason },
      });
      const notice = remoteNotice.workspaceArchiveOnClose
        ? "已按设置请求检查本任务新建的专属 Workspace 是否可归档。归档可能一并收起其中的 Agent 与终端；结果以活动记录为准。"
        : remoteNotice.hadActiveAgent ? "外部 Paseo Agent 未自动停止。" : "";
      // Mark this closure so historical closed tasks with the same policy do not claim a check was requested.
      this.activity(taskId, actor, "task_closed", notice ? `${reason}\n\n${notice}` : reason, now,
        remoteNotice.workspaceArchiveOnClose ? `act_close_archive_${taskId}` : undefined);
      this.store.closePendingExternalStarts(taskId);
      return { task: presentTask(this.requireTask(taskId)), canceledRunIds: runs.map((run) => run.id), remoteNotice, blockedDependents };
    });
    for (const runId of result.canceledRunIds) {
      this.advanceTurnGeneration(runId);
      this.forgetRun(runId);
    }
    this.archive.enqueueClose(taskId);
    emitFolioEvent({ type: "task.closed", taskId, at: now });
    await this.flushReadyWaits();
    await this.drainWaitingSlots(result.task.projectId, { deferRemote: true });
    return result;
  }

  async acceptTask(taskId: string, actor: WorkflowActor, expectedRunId: string | null): Promise<void> {
    if (actor.kind !== "human") throw new HttpError(403, "human_accept_required", "验收只能由人完成。");
    assertSetupProposalSettled(this.store, taskId);
    await this.completeWorkflowTask(taskId, actor, { expectedRunId });
  }

  private async completeWorkflowTask(
    taskId: string,
    actor: WorkflowActor,
    input: { summary?: string; stageRunId?: string; expectedRunId?: string | null; followUp?: "await" | "background"; responseFinished?: Promise<boolean> },
  ): Promise<void> {
    const task = this.requireTask(taskId);
    assertTaskNotClosed(task);
    if (!this.store.taskHasStages(taskId)) throw new HttpError(400, "no_stages", "任务没有流程阶段。");
    const now = this.stamp();
    const emitted: { stage: { stageRunId: string; summary: string } | null } = { stage: null };
    const completionId = this.store.transaction(() => {
      const freshTask = this.store.getTask(taskId);
      if (!freshTask) throw new HttpError(404, "not_found", "任务不存在。");
      assertTaskNotClosed(freshTask);
      if (workflowAlreadyDone(freshTask)) {
        throw new HttpError(409, "already_done", "任务已经验收。");
      }
      if (input.expectedRunId !== undefined && (freshTask.current_run_id ?? null) !== input.expectedRunId) {
        throw new HttpError(409, "stale_run", "这次运行已经不是当前阶段。");
      }
      this.assertPaseoAction(freshTask.current_run_id ? this.store.getStageRun(freshTask.current_run_id) : null, actor);
      const close = resolveWorkflowClose(this.store, freshTask, this.store.listTaskStages(taskId), { stageRunId: input.stageRunId, actor });
      if (close.kind !== "ready") {
        if (close.kind === "workflow_blocked") {
          throw new HttpError(409, "workflow_blocked", "任务受阻或已失败，不能结单。");
        }
        throw new HttpError(409, "stages_open", "还有未完成的阶段，不能验收。");
      }
      const { stage: last, run: candidate } = close;
      if (candidate) {
        if (actor.tokenId) {
          const token = this.store.getRunToken(actor.tokenId);
          if (!token || token.revoked_at !== null || token.task_id !== taskId || token.stage_run_id !== candidate.id) {
            throw new HttpError(401, "agent_auth", "令牌无效或已吊销。");
          }
        }
        this.assertCanDeliver(candidate, actor);
        const humanSummary = actor.kind === "human" || last.kind === "human_only";
        const raw = (input.summary ?? "").trim();
        const summary = humanSummary ? (raw || "验收通过") : raw;
        this.captureCachedUsage(candidate);
        this.store.updateStageRun(candidate.id, {
          status: "delivered",
          error: null,
          delivery_summary: summary,
          delivered_by: actor.name,
          finished_at: now,
          updated_at: now,
          auto_reject_parked: 0,
          reuse_baseline_json: null,
        });
        this.advanceTurnGeneration(candidate.id);
        this.store.updateTaskStage(last.id, { status: "delivered", updated_at: now });
        this.forgetRun(candidate.id);
        this.activity(taskId, actor, "stage_delivered", `${last.name} 已交付。${summary ? ` ${summary}` : ""}`.trim());
        this.store.appendTaskEvent({
          type: "stage.delivered",
          taskId,
          projectId: freshTask.project_id,
          stageId: last.id,
          stageRunId: candidate.id,
          at: now,
          payload: { stageName: last.name, summary },
        });
        emitted.stage = { stageRunId: candidate.id, summary };
      }
      this.store.revokeTaskRunTokens(taskId, now);
      this.store.updateTask(taskId, {
        status: "done",
        completed_at: now,
        workflow_state: "completed",
        current_stage_id: last.id,
        current_run_id: null,
        auto_reject_count: 0,
        auto_reject_source_stage_id: null,
        updated_at: now,
      });
      const humanClose = actor.kind === "human" || (actor.allowHumanStage === true && last.kind === "human_only");
      const id = this.activity(taskId, actor, "accepted", humanClose ? `${actor.name} 验收通过。` : `${actor.name} 完成最后阶段，流程已完成。`, now);
      this.store.appendTaskEvent({
        type: "workflow.completed",
        taskId,
        projectId: freshTask.project_id,
        stageId: last.id,
        stageRunId: null,
        at: now,
        payload: {},
      });
      this.settleLaunchingExternalEvents(taskId, "started");
      return id;
    });
    if (emitted.stage) {
      emitFolioEvent({ type: "stage_delivered", taskId, stageRunId: emitted.stage.stageRunId, at: now, payload: { summary: emitted.stage.summary } });
    }
    emitFolioEvent({ type: "workflow.completed", taskId, at: now });
    this.archive.enqueue(taskId, emitted.stage?.stageRunId ?? null, completionId, input.responseFinished);
    const followUp = async () => {
      await this.evaluateBlockedDependents(taskId);
      await this.flushReadyWaits();
      await this.drainWaitingSlots(task.project_id);
    };
    if (input.followUp === "background") {
      void followUp().catch((error: unknown) => {
        console.error("[folio] timer", error instanceof Error ? error.name : "error");
      });
      return;
    }
    await followUp();
  }

  async approveStage(taskId: string, stageId: string, actor: WorkflowActor, input: { summary: string; expectedRunId?: string | null }): Promise<void> {
    const task = this.requireTask(taskId);
    assertTaskNotClosed(task);
    assertSetupProposalSettled(this.store, taskId);
    this.assertExpectedRun(task, input.expectedRunId);
    const stage = this.store.getActiveTaskStage(stageId);
    if (!stage || stage.task_id !== taskId) throw new HttpError(404, "not_found", "阶段不存在。");
    const next = this.store.listTaskStages(taskId).find((item) => item.position > stage.position);
    if (stage.status === "delivered" && next) {
      if (next.status === "pending" && task.current_stage_id === stage.id) {
        await this.enterStage(taskId, next.id, actor);
        await this.flushReadyWaits();
      }
      return;
    }
    this.assertStageRunAligned(task, stage.id);
    const run = task.current_run_id ? this.store.getStageRun(task.current_run_id) : null;
    if (!run || run.task_stage_id !== stageId || OPEN_RUN_STATUS[run.status] !== true) {
      throw new HttpError(409, "not_active", "这个阶段当前没有可通过的运行。");
    }
    if (run.kind === "human_only" && actor.kind !== "human" && actor.allowHumanStage !== true) {
      throw new HttpError(403, "forbidden", "这个令牌不能代过纯人工阶段。");
    }
    await this.deliverStage(taskId, run.id, actor, input);
  }

  async snoozeTimeout(taskId: string, stageId: string, actor: WorkflowActor, input: { expectedRunId: string; extendSeconds?: number }): Promise<void> {
    if (actor.kind !== "human") throw new HttpError(403, "forbidden", "只有人可以延后超时提醒。");
    const now = this.now();
    this.store.transaction(() => {
      const task = this.requireTask(taskId);
      assertTaskNotClosed(task);
      this.assertExpectedRun(task, input.expectedRunId);
      const run = task.current_run_id ? this.store.getStageRun(task.current_run_id) : null;
      const stage = this.store.getActiveTaskStage(stageId);
      if (task.current_stage_id !== stageId || run?.task_stage_id !== stageId || !stage || stage.task_id !== taskId) {
        throw new HttpError(409, "stale_run", "这次运行已经不是当前阶段。");
      }
      this.assertPaseoAction(run, actor);
      if (run.kind !== "agent" || run.status !== "running" || !run.timeout_escalated_at || stage.timeout_seconds === null
        || run.auto_reject_parked === 1 || task.workflow_state !== "running" || observedPermissions(this.store, run).length > 0) {
        throw new HttpError(409, "timeout_not_active", "当前运行没有可延后的超时提醒。");
      }
      const seconds = input.extendSeconds ?? stage.timeout_seconds;
      if (!Number.isInteger(seconds) || seconds < STAGE_TIMEOUT_MIN_SECONDS || seconds > STAGE_TIMEOUT_MAX_SECONDS) {
        throw new HttpError(400, "bad_field", "extendSeconds 必须是 60 到 2592000 之间的整数。");
      }
      const until = new Date(now.getTime() + seconds * 1000).toISOString();
      this.store.updateStageRun(run.id, { timeout_escalated_at: null, timeout_snoozed_until: until, updated_at: now.toISOString() });
      this.activity(taskId, actor, "stage_timeout_snoozed", `「${stage.name}」继续等待，超时提醒延后至 ${until}。`, now.toISOString());
    });
  }

  async rejectStage(taskId: string, targetStageId: string, actor: WorkflowActor, input: { reason: string; expectedRunId?: string | null; expectedUnreconciled?: boolean; candidateIndex?: number }): Promise<void> {
    if (actor.kind !== "human" && actor.allowWorkflowAdmin !== true) {
      throw new HttpError(403, "forbidden", "只有人可以打回阶段。");
    }
    const task = this.requireTask(taskId);
    assertTaskNotClosed(task);
    this.assertExpectedRun(task, input.expectedRunId);
    const target = this.store.getActiveTaskStage(targetStageId);
    if (!target || target.task_id !== taskId) throw new HttpError(400, "bad_stage", "打回目标阶段不存在。");
    const current = task.current_stage_id ? this.store.getTaskStage(task.current_stage_id) : null;
    if (!current) throw new HttpError(409, "no_stage", "任务还没有进入阶段。");
    this.assertStageRunAligned(task, current.id);
    if (target.position > current.position) throw new HttpError(400, "bad_stage", "只能打回到当前或更早的阶段。");
    const reason = input.reason.trim();
    if (!reason) throw new HttpError(400, "bad_field", "打回原因不能为空。");
    const pointed = task.current_run_id ? this.store.getStageRun(task.current_run_id) : null;
    this.assertPaseoAction(pointed, actor);
    const run = pointed && pointed.task_stage_id === current.id && OPEN_RUN_STATUS[pointed.status] === true ? pointed : null;
    const now = this.stamp();
    const comment = {
      id: newId("cmt"),
      task_id: taskId,
      stage_run_id: run?.id ?? null,
      actor_type: actor.kind === "agent" ? "agent" as const : "human" as const,
      actor_name: actor.name,
      body: reason,
      created_at: now,
    };
    const prepared = this.store.transaction(() => {
      const freshTask = this.store.getTask(taskId);
      const freshTarget = this.store.getActiveTaskStage(target.id);
      if (!freshTask || !freshTarget || freshTarget.task_id !== taskId) return null;
      assertTaskNotClosed(freshTask);
      this.assertExpectedRun(freshTask, input.expectedRunId);
      const freshRun = freshTask.current_run_id ? this.store.getStageRun(freshTask.current_run_id) : null;
      this.assertPaseoAction(freshRun, actor);
      const index = input.candidateIndex;
      const selected = index === undefined ? undefined : this.candidates(freshTarget)[index];
      if (index !== undefined && (actor.kind !== "human" || freshTask.current_stage_id !== freshTarget.id || freshTarget.kind !== "agent"
        || !Number.isInteger(index) || index < 0 || !selected)) {
        throw new HttpError(400, "bad_field", "candidateIndex 必须指向当前代理阶段的候选模型。");
      }
      if (freshRun?.status === "starting" && this.launching.has(freshRun.id)) {
        throw new HttpError(409, "already_starting", "当前阶段正在启动代理，请等待创建完成或目录对账后再打回。");
      }
      // Directory adoption can change what the operator verified without changing the run id.
      if (input.expectedUnreconciled !== undefined && isUnreconciledRun(freshRun) !== input.expectedUnreconciled) {
        throw new HttpError(409, "stale_reject_context", "代理的对账状态已变化，请根据当前状态重新决定是否打回。");
      }
      this.store.cancelActiveStageWaits(taskId, now);
      if (run) {
        this.captureCachedUsage(run);
        this.store.revokeRunTokens(run.id, now);
        this.store.updateStageRun(run.id, {
          status: "rejected",
          delivery_summary: reason,
          finished_at: now,
          updated_at: now,
          auto_reject_parked: 0,
        });
        this.advanceTurnGeneration(run.id);
      }
      this.store.insertComment(comment);
      this.store.resetAcceptanceChecks(taskId);
      const candidateNote = selected && index !== undefined ? `（指定候选模型 ${selected.provider}，第 ${index + 1} 项）` : "";
      this.activity(taskId, actor, "stage_rejected", `打回到${target.name}：${reason}${candidateNote}`, now);
      this.store.appendTaskEvent({
        type: "stage.rejected",
        taskId,
        projectId: freshTask.project_id,
        stageId: current.id,
        stageRunId: run?.id ?? null,
        at: now,
        payload: { stageName: current.name, targetStageId: freshTarget.id, targetStageName: freshTarget.name, reason },
      });
      this.store.resetTaskStagesFrom(taskId, target.position, now);
      const reopening = workflowAlreadyDone(freshTask);
      this.store.updateTask(taskId, {
        auto_reject_count: reopening ? 1 : freshTask.auto_reject_count + 1,
        ...(reopening ? { status: "in_progress" as const } : {}),
        updated_at: now,
      });
      return this.prepareStageInTx(taskId, target.id, actor, { rejectionJson: stageRejectionJson(comment, current, index) });
    });
    publishComment(comment);
    if (run) this.forgetRun(run.id);
    if (prepared?.kind === "agent") await this.spawnAgent(prepared.run, prepared.token);
    if (prepared?.kind === "delay" && prepared.run.wake_at && prepared.run.wake_at <= this.stamp()) {
      await this.deliverStage(prepared.run.task_id, prepared.run.id, { kind: "system", name: "定时器" }, { summary: "定时等待已到期" });
    }
    await this.flushReadyWaits();
    await this.drainWaitingSlots(task.project_id);
  }

  async rejectByRunToken(
    actor: { taskId: string; stageRunId: string; tokenId: string; name: string },
    input: { reason: unknown; targetStageId?: unknown },
  ): Promise<void> {
    const task = this.requireTask(actor.taskId);
    const run = this.store.getStageRun(actor.stageRunId);
    const stage = run ? this.store.getTaskStage(run.task_stage_id) : null;
    const tokenRow = this.store.getRunToken(actor.tokenId);
    if (
      !run || !stage || !tokenRow
      || tokenRow.revoked_at !== null
      || tokenRow.stage_run_id !== run.id
      || tokenRow.task_id !== task.id
      || run.task_id !== task.id
      || task.current_run_id !== run.id
    ) {
      throw new HttpError(401, "agent_auth", "令牌无效或已吊销。");
    }
    if (OPEN_RUN_STATUS[run.status] !== true) throw new HttpError(409, "not_active", "这次运行已经结束。");
    const reason = typeof input.reason === "string" ? input.reason.trim() : "";
    if (!reason) throw new HttpError(400, "bad_field", "打回原因不能为空。");
    if (reason.length > 4000) throw new HttpError(400, "bad_field", "打回原因太长。");
    const now = this.stamp();
    const outcome = this.store.transaction(() => {
      const freshTask = this.store.getTask(task.id);
      const freshRun = this.store.getStageRun(run.id);
      const freshStage = freshRun ? this.store.getTaskStage(freshRun.task_stage_id) : null;
      const freshToken = this.store.getRunToken(actor.tokenId);
      if (
        !freshTask || !freshRun || !freshStage || !freshToken
        || freshToken.revoked_at !== null
        || freshTask.current_run_id !== freshRun.id
        || freshRun.task_id !== task.id
        || freshStage.task_id !== task.id
      ) {
        throw new HttpError(409, "not_current", "这次运行已经不是当前阶段。");
      }
      if (OPEN_RUN_STATUS[freshRun.status] !== true) throw new HttpError(409, "not_active", "这次运行已经结束。");
      const target = resolveAgentRejectTarget(freshStage, this.store.listTaskStages(task.id), input.targetStageId);
      const hardLimit = rejectHardLimit(freshTask.max_rejects);
      if (freshTask.auto_reject_count >= hardLimit) {
        const limitMessage = `自动打回已达硬上限（${freshTask.auto_reject_count}/${hardLimit}）`;
        const parked = {
          id: newId("cmt"),
          task_id: task.id,
          stage_run_id: freshRun.id,
          actor_type: "system" as const,
          actor_name: "Folio",
          body: `${limitMessage}。本次未打回。原因：${reason}`,
          created_at: now,
        };
        this.store.revokeRunTokens(freshRun.id, now);
        this.store.updateStageRun(freshRun.id, { status: "waiting_human", auto_reject_parked: 1, updated_at: now });
        this.advanceTurnGeneration(freshRun.id);
        // 看板上的人工受阻只改 status。触顶停靠不能把它盖成待验收，否则批准会直接结单。
        const humanHeld = this.humanBlockHeld(freshTask);
        this.store.updateTask(task.id, {
          workflow_state: "waiting_human",
          ...(humanHeld ? {} : { status: "awaiting_review" as const }),
          current_stage_id: freshStage.id,
          updated_at: now,
        });
        this.store.insertComment(parked);
        this.activity(task.id, { kind: "system", name: "Folio" }, "auto_reject_limited", `${limitMessage}：${reason}`);
        return { kind: "parked" as const, comment: parked, prepared: null };
      }
      this.store.cancelActiveStageWaits(task.id, now);
      const comment = {
        id: newId("cmt"),
        task_id: task.id,
        stage_run_id: freshRun.id,
        actor_type: "agent" as const,
        actor_name: actor.name,
        body: reason,
        created_at: now,
      };
      this.store.revokeRunTokens(freshRun.id, now);
      this.store.updateStageRun(freshRun.id, {
        status: "rejected",
        delivery_summary: reason,
        finished_at: now,
        updated_at: now,
        auto_reject_parked: 0,
      });
      this.advanceTurnGeneration(freshRun.id);
      this.store.insertComment(comment);
      this.store.resetAcceptanceChecks(task.id);
      this.activity(task.id, { kind: "agent", name: actor.name }, "stage_rejected", `打回到${target.name}：${reason}`, now);
      this.store.appendTaskEvent({
        type: "stage.rejected",
        taskId: task.id,
        projectId: freshTask.project_id,
        stageId: freshStage.id,
        stageRunId: freshRun.id,
        at: now,
        payload: { stageName: freshStage.name, targetStageId: target.id, targetStageName: target.name, reason },
      });
      this.store.updateTask(task.id, {
        auto_reject_count: freshTask.auto_reject_count + 1,
        updated_at: now,
      });
      this.store.resetTaskStagesFrom(task.id, target.position, now);
      const prepared = this.prepareStageInTx(task.id, target.id, { kind: "agent", name: actor.name, stageRunId: freshRun.id, tokenId: actor.tokenId }, {
        rejectionJson: stageRejectionJson(comment, freshStage),
      });
      return { kind: "rejected" as const, comment, prepared };
    });
    publishComment(outcome.comment);
    this.forgetRun(run.id);
    if (outcome.kind === "rejected" && outcome.prepared?.kind === "agent") await this.spawnAgent(outcome.prepared.run, outcome.prepared.token);
    if (outcome.kind === "rejected" && outcome.prepared?.kind === "delay" && outcome.prepared.run.wake_at && outcome.prepared.run.wake_at <= this.stamp()) {
      await this.deliverStage(outcome.prepared.run.task_id, outcome.prepared.run.id, { kind: "system", name: "定时器" }, { summary: "定时等待已到期" });
    }
    await this.flushReadyWaits();
    await this.drainWaitingSlots(task.project_id);
    if (outcome.kind === "parked") throw new HttpError(409, "auto_reject_limit", "自动打回已达硬上限，任务已交给人工。当前令牌已失效。");
  }

  async updateTaskContentByRun(
    actor: { taskId: string; stageRunId: string; tokenId: string; name: string },
    body: Record<string, unknown>,
  ): Promise<{ task: TaskDto; changedFields: string[]; revisionCommentId: string }> {
    if (Object.hasOwn(body, "templateId")) {
      throw new HttpError(403, "forbidden", "阶段令牌不能修改流程模板。", undefined, "Stage tokens cannot change the workflow template.");
    }
    this.assertRunCanEditContent(actor);
    const parsed = parseRunContentEdit(body);
    const current = this.store.getTask(actor.taskId);
    if (!current) throw new HttpError(404, "not_found", "任务不存在。");
    if (changedContent(current, parsed).length === 0) {
      throw new HttpError(400, "no_change", "提交的内容与当前任务正文一致，未产生变更。");
    }
    const saved = this.store.transaction(() => {
      const fresh = this.assertRunCanEditContent(actor);
      const changed = changedContent(fresh.task, parsed);
      if (changed.length === 0) throw new HttpError(400, "no_change", "提交的内容与当前任务正文一致，未产生变更。");
      const now = this.stamp();
      const patch: { title?: string; description?: string; acceptance_criteria?: string; updated_at: string } = { updated_at: now };
      for (const item of changed) patch[item.column] = item.after;
      this.store.updateTask(fresh.task.id, patch);
      const comment = {
        id: newId("cmt"),
        task_id: fresh.task.id,
        stage_run_id: fresh.run.id,
        actor_type: "agent" as const,
        actor_name: actor.name,
        body: contentTrail(parsed.reason, actor.name, fresh.stage.name, fresh.run.attempt, now, changed),
        created_at: now,
      };
      this.store.insertComment(comment);
      this.store.insertActivity({
        id: newId("act"),
        task_id: fresh.task.id,
        actor_type: "agent",
        actor_name: actor.name,
        kind: "task_content_updated",
        body: `修改了需求正文（${changed.map((item) => item.label).join("、")}）：${parsed.reason}`,
        created_at: now,
      });
      const task = this.store.getTask(fresh.task.id);
      if (!task) throw new HttpError(404, "not_found", "任务不存在。");
      return { task, comment, changedFields: changed.map((item) => item.key) };
    });
    publishComment(saved.comment);
    return { task: presentTask(saved.task), changedFields: saved.changedFields, revisionCommentId: saved.comment.id };
  }

  async evaluateBlockedDependents(sourceTaskId: string): Promise<void> {
    await this.wakeTasks(this.dependentTaskIds(sourceTaskId));
  }

  dependentTaskIds(sourceTaskId: string): string[] {
    const ids = this.store
      .listBlockLinks()
      .filter((link) => link.source_task_id === sourceTaskId)
      .map((link) => link.target_task_id);
    return [...new Set(ids)];
  }

  async wakeTasks(taskIds: string[]): Promise<void> {
    const ids = [...new Set(taskIds)];
    // earlier_first must rank a batch by task age, not by the order the blocks links were inserted.
    const ranked = ids.filter((taskId) => this.earlierFirstAgentWake(taskId)).sort((leftId, rightId) => this.compareTaskAge(leftId, rightId));
    const rankedIds = new Set(ranked);
    for (const taskId of ranked) this.batchCompetitors.add(taskId);
    const heldProjects = new Set<string>();
    for (const taskId of ranked) {
      const projectId = this.store.getTask(taskId)?.project_id;
      if (!projectId || heldProjects.has(projectId)) continue;
      heldProjects.add(projectId);
      this.batchHoldCount.set(projectId, (this.batchHoldCount.get(projectId) ?? 0) + 1);
    }
    try {
      for (const taskId of [...ranked, ...ids.filter((taskId) => !rankedIds.has(taskId))]) {
        try {
          await this.wake(taskId);
        } catch (error: unknown) {
          // 上游结单事务已经提交。一张下游拒绝结单不能取消其余下游，也不能让调用方跳过随后的槽位清理。
          const detail = error instanceof HttpError ? `${error.status} ${error.code}` : error instanceof Error ? error.name : "error";
          console.error("[folio] wake", detail);
        }
      }
    } finally {
      for (const taskId of ranked) this.batchCompetitors.delete(taskId);
      const released: string[] = [];
      for (const projectId of heldProjects) {
        const left = (this.batchHoldCount.get(projectId) ?? 1) - 1;
        if (left > 0) this.batchHoldCount.set(projectId, left);
        else {
          this.batchHoldCount.delete(projectId);
          if (this.deferredSlotProjects.delete(projectId)) released.push(projectId);
        }
      }
      for (const projectId of released) await this.drainWaitingSlots(projectId);
    }
  }

  private earlierFirstAgentWake(taskId: string): boolean {
    const task = this.store.getTask(taskId);
    if (!task || task.workflow_state !== "waiting_dependencies" || this.unmetBlocks(taskId).length > 0) return false;
    const project = this.store.getProject(task.project_id);
    if (!project || readSchedulingPolicy(this.store) !== "earlier_first") return false;
    const stage = this.agentStageReachedThisTurn(task);
    if (!stage) return false;
    if (project.max_concurrency > 0) return true;
    return stageBucket(stageLimitOf(stage)) != null;
  }

  private agentStageReachedThisTurn(task: TaskRow): TaskStageRow | null {
    const stages = [...this.store.listTaskStages(task.id)].sort((left, right) => left.position - right.position);
    let stage = selectPendingStage(task.current_stage_id, stages);
    const seen = new Set<string>();
    const now = this.stamp();
    while (stage?.kind === "delay" && !seen.has(stage.id)) {
      seen.add(stage.id);
      let wakeAt: string;
      try {
        wakeAt = computeStageWakeAt(stage, new Date(now));
      } catch {
        return null;
      }
      if (wakeAt > now) return null;
      stage = stages.find((item) => item.position > stage!.position) ?? null;
    }
    return stage?.kind === "agent" ? stage : null;
  }

  private compareTaskAge(leftId: string, rightId: string): number {
    const left = this.store.getTask(leftId);
    const right = this.store.getTask(rightId);
    if (!left || !right) return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
    if (left.created_at !== right.created_at) return left.created_at < right.created_at ? -1 : 1;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  }

  async drainWaitingSlots(projectId: string, options?: { deferRemote?: boolean }): Promise<void> {
    if ((this.batchHoldCount.get(projectId) ?? 0) > 0) {
      this.deferredSlotProjects.add(projectId);
      return;
    }
    if (this.stopped) return;
    const tried = new Set<string>();
    try {
      for (;;) {
        if (this.stopped) return;
        // A create that was already in flight can resume this loop while a batch is still admitting siblings.
        if ((this.batchHoldCount.get(projectId) ?? 0) > 0) {
          this.deferredSlotProjects.add(projectId);
          return;
        }
        const claimed = this.store.transaction(() => {
          const project = this.store.getProject(projectId);
          if (!project) return null;
          if (project.max_concurrency > 0 && this.store.countRunningTasks(projectId) >= project.max_concurrency) return null;
          const next = this.store.listTasksByWorkflow(projectId, "waiting_slot").find((candidate) => {
            if (tried.has(candidate.id)) return false;
            const queuedStage = candidate.current_stage_id ? this.store.getTaskStage(candidate.current_stage_id) : null;
            return !queuedStage || !this.stageBucketFull(queuedStage, projectId, candidate.id);
          });
          if (!next) return null;
          const task = this.store.getTask(next.id);
          const run = task?.current_run_id ? this.store.getStageRun(task.current_run_id) : null;
          if (task && run && run.task_id === task.id && run.status === "starting") {
            const stage = this.store.getTaskStage(run.task_stage_id);
            if (!stage) return null;
            if (this.olderBatchCompetitorWaiting(task, stage)) return { mode: "held" as const };
            const now = this.stamp();
            const unmet = this.unmetBlocks(task.id);
            if (unmet.length > 0) {
              this.store.revokeRunTokens(run.id, now);
              this.store.updateStageRun(run.id, { status: "canceled", finished_at: now, updated_at: now, reuse_baseline_json: null });
              this.advanceTurnGeneration(run.id);
              this.forgetRun(run.id);
              this.markWaiting(task, unmet, stage.id, run.rejection_json ?? null);
              // The head can no longer take the slot. Keep walking the queue or the free slot stays empty.
              return { mode: "released" as const, taskId: task.id };
            }
            const humanHeld = this.humanBlockHeld(task);
            this.store.updateTask(task.id, {
              workflow_state: "running",
              ...(humanHeld ? {} : { status: "in_progress" as const }),
              updated_at: now,
            });
            // A run row can be reserved by delivery before it has a slot to run.
            this.store.updateStageRun(run.id, { started_at: now, updated_at: now });
            this.store.revokeRunTokens(run.id, now);
            return { mode: "spawn" as const, taskId: task.id, run: { ...run, started_at: now, updated_at: now }, token: this.issueToken(run, stage, now) };
          }
          return { mode: "launch" as const, taskId: next.id };
        });
        if (!claimed) return;
        if (claimed.mode === "held") {
          this.deferredSlotProjects.add(projectId);
          return;
        }
        if (claimed.mode === "released") continue;
        if (claimed.mode === "spawn") await this.startPreparedAgent(claimed.run, claimed.token, options?.deferRemote);
        else await this.launch(claimed.taskId, { kind: "system", name: "Folio" }, { fromQueue: true, deferRemote: options?.deferRemote });
        const after = this.store.getTask(claimed.taskId);
        if (after?.workflow_state === "waiting_slot") {
          const stage = after.current_stage_id ? this.store.getTaskStage(after.current_stage_id) : null;
          if (stage && this.stageBucketFull(stage, projectId, after.id)) {
            tried.add(after.id);
            continue;
          }
          const head = this.store.listTasksByWorkflow(projectId, "waiting_slot")[0];
          // Full slot: this task is still the head. An older waiter that appeared mid-drain is not.
          if (!head || head.id === claimed.taskId) return;
          tried.add(claimed.taskId);
        }
      }
    } finally {
      await this.flushReadyWaits();
    }
  }

  private async drainIfYielded(taskId: string): Promise<void> {
    const task = this.store.getTask(taskId);
    if (!task || task.workflow_state !== "waiting_slot") return;
    const project = this.store.getProject(task.project_id);
    if (!project) return;
    if (project.max_concurrency > 0 && this.store.countRunningTasks(project.id) >= project.max_concurrency) return;
    await this.drainWaitingSlots(project.id);
  }

  async noteConcurrency(projectId: string, before: number, after: number): Promise<void> {
    if (after !== before && (after === 0 || after > before)) await this.drainWaitingSlots(projectId);
  }

  async noteProjectMove(taskId: string, fromProjectId: string, toProjectId: string): Promise<void> {
    if (fromProjectId === toProjectId) return;
    this.enforceCapacity(taskId);
    await this.drainWaitingSlots(fromProjectId);
    await this.drainWaitingSlots(toProjectId);
  }

  async reconcileAfterConnect(): Promise<void> {
    this.armTimers();
    this.store.transaction(() => this.store.refreshStageWaitStates(this.stamp()));
    await this.processDueTimers();
    this.settleLaunchingEvents();
    await this.resumePendingExternalStarts();
    for (const run of this.store.listStageRunsByStatus(["starting", "running"])) {
      if (this.stopped) return;
      if (this.tracked.has(run.id)) continue;
      await this.reconcileRun(run.id);
    }
    this.settleLaunchingEvents();
    if (this.stopped) return;
    for (const task of this.store.listTasksByWorkflowState("waiting_dependencies")) {
      if (this.stopped) return;
      try {
        await this.wake(task.id);
      } catch (error: unknown) {
        // 结单已经落库。启动恢复不是那次调用栈，一张下游拒绝结单不能让 start() 拒绝，也不能停掉其余下游和随后的槽位清理。
        const detail = error instanceof HttpError ? `${error.status} ${error.code}` : error instanceof Error ? error.name : "error";
        console.error("[folio] wake", detail);
      }
    }
    const slotProjects = new Set(this.store.listTasksByWorkflowState("waiting_slot").map((task) => task.project_id));
    for (const projectId of slotProjects) {
      if (this.stopped) return;
      await this.drainWaitingSlots(projectId);
    }
    await this.flushReadyWaits();
  }

  private async resumePendingExternalStarts(): Promise<void> {
    for (const row of this.store.listPendingExternalStarts()) {
      if (this.stopped) return;
      if (!row.task_id) continue;
      const task = this.store.getTask(row.task_id);
      if (!task) continue;
      if (task.workflow_state !== "idle") {
        const outcome = this.externalStartOutcome(task.id);
        this.store.setExternalEventStart(row.id, outcome.status, outcome.error);
        continue;
      }
      try {
        await this.startWorkflow(task.id, { kind: "system", name: "Folio" }, { deferRemote: true });
        const outcome = this.externalStartOutcome(task.id);
        this.store.setExternalEventStart(row.id, outcome.status, outcome.error);
      } catch (error) {
        if (error instanceof HttpError && error.code === "no_template") {
          this.store.setExternalEventStart(row.id, "skipped_no_template", null);
          continue;
        }
        const reason = redactSensitiveText(error instanceof Error ? error.message : "流程没有启动。", this.bridge.knownSecrets());
        this.store.setExternalEventStart(row.id, "failed", reason);
      }
    }
  }

  private externalStartOutcome(taskId: string): { status: "launching" | "started" | "queued" | "failed"; error: string | null } {
    const outcome = classifyStart(this.store, taskId);
    const error = outcome.error ? redactSensitiveText(outcome.error, this.bridge.knownSecrets()) : null;
    if (outcome.status === "launching" || outcome.status === "queued" || outcome.status === "failed" || outcome.status === "started") {
      return { status: outcome.status, error };
    }
    return { status: "failed", error: error ?? "流程没有启动。" };
  }

  private settleLaunchingEvents(): void {
    for (const row of this.store.listExternalEventsByStart("launching")) {
      if (!row.task_id) continue;
      const outcome = this.externalStartOutcome(row.task_id);
      if (outcome.status === "launching") continue;
      this.store.setExternalEventStart(row.id, outcome.status, outcome.error);
    }
  }

  private settleLaunchingExternalEvents(taskId: string, status: "started"): void {
    if (!this.launchReached(taskId)) return;
    this.store.markLaunchingEventsStarted(taskId, status);
  }

  private launchReached(taskId: string): boolean {
    const task = this.store.getTask(taskId);
    if (!task) return false;
    if (
      task.workflow_state === "waiting_human"
      || task.workflow_state === "waiting_timer"
      || task.workflow_state === "awaiting_delivery"
      || task.workflow_state === "completed"
    ) {
      return true;
    }
    const run = task.current_run_id ? this.store.getStageRun(task.current_run_id) : null;
    if (run?.status === "delivered") return true;
    return task.workflow_state === "running" && run !== null && run.status !== "starting";
  }

  private turnGenerationOf(runId: string): number {
    return this.turnGeneration.get(runId) ?? 0;
  }

  private advanceTurnGeneration(runId: string): void {
    this.turnGeneration.set(runId, this.turnGenerationOf(runId) + 1);
  }

  async processDueTimers(nowDate?: Date): Promise<void> {
    const job = this.timerSweep.then(() => this.sweepDueTimers(nowDate));
    this.timerSweep = job.then(
      () => undefined,
      () => undefined,
    );
    return job;
  }

  private kickTimers(nowDate?: Date): void {
    void this.processDueTimers(nowDate).catch((error: unknown) => {
      console.error("[folio] timer", error instanceof Error ? error.name : "error");
    });
  }

  private async sweepDueTimers(nowDate?: Date): Promise<void> {
    if (this.stopped) return;
    const now = nowDate ?? this.now();
    const nowIso = now.toISOString();
    for (const candidate of this.store.listStageTimeoutCandidates(nowIso)) {
      const applyTimeout = () => {
        const run = this.store.getStageRun(candidate.id);
        if (!run || run.kind !== "agent" || run.status !== "running" || run.timeout_escalated_at
          || run.paseo_unreachable_at || run.auto_reject_parked === 1) return null;
        const task = this.store.getTask(run.task_id);
        const stage = this.store.getActiveTaskStage(run.task_stage_id);
        if (!task || task.current_run_id !== run.id || task.current_stage_id !== stage?.id || isTaskClosed(task)
          || task.workflow_state !== "running" || stage.kind !== "agent" || stage.timeout_seconds === null
          || observedPermissions(this.store, run).length > 0) return null;
        const timeoutSeconds = stage.timeout_seconds;
        const startedAt = Date.parse(run.started_at);
        const deadline = Math.max(startedAt + timeoutSeconds * 1000, run.timeout_snoozed_until ? Date.parse(run.timeout_snoozed_until) : 0);
        if (!Number.isFinite(deadline) || now.getTime() < deadline) return null;
        const escalationCount = (run.timeout_escalation_count ?? 0) + 1;
        this.store.updateStageRun(run.id, { timeout_escalated_at: nowIso, timeout_snoozed_until: null, timeout_escalation_count: escalationCount, updated_at: nowIso });
        const elapsed = Math.floor((now.getTime() - startedAt) / 1000);
        this.activity(task.id, { kind: "system", name: "Folio" }, "stage_timeout_escalated",
          `「${stage.name}」已运行 ${elapsed} 秒（阈值 ${timeoutSeconds} 秒）。未自动取消、重跑或通过。`, nowIso);
        return { timeoutSeconds, escalationCount, mode: stage.timeout_escalation ?? "inbox" };
      };
      const payload = this.store.transaction(applyTimeout);
      if (payload) emitFolioEvent({ type: "stage.timeout_escalated", taskId: candidate.task_id, stageRunId: candidate.id, at: nowIso, payload });
    }
    const due = this.store.listDueTimerStageRuns(nowIso);
    await Promise.all(due.map((run) => this.finishDueTimer(run.id)));
  }

  private async finishDueTimer(runId: string): Promise<void> {
    try {
      await this.completeTimer(runId);
    } catch (error: unknown) {
      if (error instanceof HttpError && error.status === 409) {
        console.error("[folio] timer", `${error.status} ${error.code}`);
        return;
      }
      throw error;
    }
  }

  private async launch(taskId: string, actor: WorkflowActor, options?: StageEnterOptions): Promise<void> {
    const task = this.store.getTask(taskId);
    if (!task || isTaskClosed(task)) return;
    const unmet = this.unmetBlocks(taskId);
    if (unmet.length > 0) {
      this.markWaiting(task, unmet, task.current_stage_id ?? undefined);
      return;
    }
    const stage = this.pendingStage(task);
    if (!stage) return;
    await this.enterStage(taskId, stage.id, actor, options);
  }

  private pendingStage(task: TaskRow): TaskStageRow | null {
    return selectPendingStage(task.current_stage_id, this.store.listTaskStages(task.id));
  }

  private async wake(taskId: string): Promise<void> {
    const task = this.store.getTask(taskId);
    if (!task || task.workflow_state !== "waiting_dependencies") return;
    if (this.unmetBlocks(taskId).length > 0) return;
    if (this.store.hasUnsatisfiedStageWait(taskId)) return;
    if (this.store.activeWaitFullySatisfied(taskId)) {
      await this.resumeStageWait(taskId);
      return;
    }
    await this.launch(taskId, { kind: "system", name: "Folio" });
  }

  private async resumeStageWait(taskId: string): Promise<void> {
    const prepared = this.store.transaction(() => {
      const task = this.store.getTask(taskId);
      if (!task || isTaskClosed(task) || task.workflow_state !== "waiting_dependencies") return null;
      if (!this.store.activeWaitFullySatisfied(taskId) || this.unmetBlocks(taskId).length > 0) return null;
      const wait = this.store.activeStageWait(taskId);
      const stage = wait ? this.store.getActiveTaskStage(wait.task_stage_id) : null;
      if (!wait || !stage || stage.task_id !== task.id || stage.status === "delivered" || stage.status === "skipped") return null;
      if (this.openRuns(taskId).length > 0) return null;
      const now = this.stamp();
      this.store.markStageWait(wait.id, "satisfied", now);
      this.store.appendTaskEvent({
        type: "stage.wait_satisfied",
        taskId: task.id,
        projectId: task.project_id,
        stageId: stage.id,
        stageRunId: null,
        at: now,
        payload: { waitId: wait.id },
      });
      return this.prepareStageInTx(taskId, stage.id, { kind: "system", name: "Folio" });
    });
    if (prepared) await this.settleStageEntry(taskId, prepared);
    const after = this.store.getTask(taskId);
    if (after?.workflow_state === "waiting_slot") await this.drainWaitingSlots(after.project_id);
  }

  async declareStageWait(taskId: string, actor: WorkflowActor, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const parsed = parseStageWaitBody(body, this.bridge.knownSecrets());
    const now = this.stamp();
    let canceledRunId: string | null = null;
    const outcome = this.store.transaction(() => {
      const task = this.requireTask(taskId);
      assertTaskNotClosed(task);
      if (workflowAlreadyDone(task)) throw new HttpError(409, "already_done", "任务已经验收。", undefined, "This task is already complete.");
      const stage = task.current_stage_id ? this.store.getActiveTaskStage(task.current_stage_id) : null;
      const run = task.current_run_id ? this.store.getStageRun(task.current_run_id) : null;
      if (!stage || stage.task_id !== task.id || stage.kind !== "agent" || !run || run.task_stage_id !== stage.id || OPEN_RUN_STATUS[run.status] !== true) {
        throw new HttpError(409, "not_active", "只有正在运行的代理阶段可以等待。", undefined, "Only a running agent stage can wait.");
      }
      if (actor.stageRunId) {
        const token = actor.tokenId ? this.store.getRunToken(actor.tokenId) : null;
        if (!token || token.revoked_at || token.stage_run_id !== run.id || token.task_id !== task.id || actor.stageRunId !== run.id) {
          throw new HttpError(401, "agent_auth", "令牌无效或已吊销。");
        }
      } else {
        this.assertExpectedRun(task, typeof body.expectedRunId === "string" || body.expectedRunId === null ? body.expectedRunId : undefined);
        this.assertPaseoAction(run, actor);
      }
      if (run.status === "starting" && this.launching.has(run.id)) {
        throw new HttpError(409, "already_starting", "当前阶段正在启动代理，请稍后再等待。", undefined, "The stage agent is still starting.");
      }
      if (this.store.activeStageWait(task.id)) {
        throw new HttpError(409, "wait_active", "当前阶段已经在等待。", undefined, "This stage is already waiting.");
      }
      const built = buildWaitRows(this.store, task, stage, run.id, parsed, now);
      if (built.already) return { waited: false, status: "already_satisfied", remoteStopped: false, triggers: built.triggers };
      this.store.insertStageWait(built.wait, built.conditions);
      this.captureCachedUsage(run);
      this.store.revokeRunTokens(run.id, now);
      this.store.updateStageRun(run.id, { status: "canceled", finished_at: now, updated_at: now, auto_reject_parked: 0 });
      this.store.updateTask(task.id, {
        workflow_state: "waiting_dependencies",
        current_stage_id: stage.id,
        current_run_id: null,
        status: this.humanBlockHeld(task) ? "blocked" : "in_progress",
        updated_at: now,
      });
      this.activity(task.id, actor, "stage_wait_started", built.wait.reason || "阶段开始等待外部事件。", now);
      this.store.appendTaskEvent({
        type: "stage.wait_started",
        taskId: task.id,
        projectId: task.project_id,
        stageId: stage.id,
        stageRunId: run.id,
        at: now,
        payload: { waitId: built.wait.id, reason: built.wait.reason },
      });
      canceledRunId = run.id;
      return { waited: true, status: "waiting", remoteStopped: false, waitId: built.wait.id, stageId: stage.id };
    });
    if (canceledRunId) {
      this.advanceTurnGeneration(canceledRunId);
      this.forgetRun(canceledRunId);
      const task = this.store.getTask(taskId);
      if (task) await this.drainWaitingSlots(task.project_id);
    }
    await this.flushReadyWaits();
    return outcome;
  }

  async cancelStageWait(taskId: string, actor: WorkflowActor, expectedRunId: string | null | undefined): Promise<Record<string, unknown>> {
    if (actor.stageRunId && actor.allowWorkflowAdmin !== true) {
      throw new HttpError(403, "forbidden", "阶段令牌不能取消等待。", undefined, "A stage token cannot cancel a wait.");
    }
    const now = this.stamp();
    const prepared = this.store.transaction(() => {
      const task = this.requireTask(taskId);
      assertTaskNotClosed(task);
      this.assertExpectedRun(task, expectedRunId);
      const wait = this.store.activeStageWait(task.id);
      if (!wait || task.workflow_state !== "waiting_dependencies") {
        throw new HttpError(409, "not_active", "当前没有可取消的阶段等待。", undefined, "There is no stage wait to cancel.");
      }
      const stage = this.store.getActiveTaskStage(wait.task_stage_id);
      this.store.markStageWait(wait.id, "canceled", now);
      this.store.appendTaskEvent({
        type: "stage.wait_canceled",
        taskId: task.id,
        projectId: task.project_id,
        stageId: wait.task_stage_id,
        stageRunId: null,
        at: now,
        payload: { waitId: wait.id },
      });
      this.activity(task.id, actor, "stage_wait_canceled", "已取消阶段等待，继续当前阶段。", now);
      if (!stage || this.unmetBlocks(task.id).length > 0) return null;
      return this.prepareStageInTx(task.id, stage.id, actor);
    });
    if (prepared?.kind === "agent") await this.spawnAgent(prepared.run, prepared.token);
    if (prepared?.kind === "delay" && prepared.run.wake_at && prepared.run.wake_at <= this.stamp()) {
      await this.deliverStage(prepared.run.task_id, prepared.run.id, { kind: "system", name: "定时器" }, { summary: "定时等待已到期" });
    }
    const task = this.requireTask(taskId);
    if (task.workflow_state === "waiting_slot") await this.drainWaitingSlots(task.project_id);
    await this.flushReadyWaits();
    return { continued: true, remoteStopped: false, workflowState: task.workflow_state };
  }

  async spawnChildTasks(taskId: string, actor: WorkflowActor, body: Record<string, unknown>): Promise<{ taskIds: string[] }> {
    const parent = this.requireTask(taskId);
    const parsed = parseChildTaskBody(body, parent.project_id);
    const now = this.stamp();
    const created = this.store.transaction(() => {
      const task = this.requireTask(taskId);
      assertTaskNotClosed(task);
      if (workflowAlreadyDone(task)) throw new HttpError(409, "already_done", "任务已经验收。", undefined, "This task is already complete.");
      const stage = task.current_stage_id ? this.store.getActiveTaskStage(task.current_stage_id) : null;
      const run = task.current_run_id ? this.store.getStageRun(task.current_run_id) : null;
      if (!stage || stage.task_id !== task.id || stage.kind !== "agent" || !run || run.task_stage_id !== stage.id || OPEN_RUN_STATUS[run.status] !== true) {
        throw new HttpError(409, "not_active", "只有正在运行的代理阶段可以创建子任务。", undefined, "Only a running agent stage can create child tasks.");
      }
      if (actor.stageRunId) {
        const token = actor.tokenId ? this.store.getRunToken(actor.tokenId) : null;
        if (!token || token.revoked_at || token.stage_run_id !== run.id || token.task_id !== task.id || actor.stageRunId !== run.id) {
          throw new HttpError(401, "agent_auth", "令牌无效或已吊销。");
        }
        if (stage.allow_agent_spawn_tasks !== 1) {
          throw new HttpError(403, "agent_spawn_disabled", "当前阶段不允许创建子任务。", undefined, "This stage cannot create child tasks.");
        }
        if (this.store.countRunChildren(run.id) + parsed.tasks.length > 20) {
          throw new HttpError(400, "child_task_limit", "这个阶段运行最多创建 20 个子任务。", undefined, "This stage run can create at most 20 child tasks.");
        }
      }
      const last = this.store.listTaskStages(task.id).at(-1);
      if (last && stage.id === last.id && parsed.tasks.some((item) => item.waitForCompletion)) {
        throw new HttpError(400, "last_stage", "最后阶段不能靠子任务完成来解锁。请改用阶段等待，完成后再交付。", undefined, "The last stage cannot wait on child tasks. Use a stage wait, then deliver.");
      }
      const spawned = insertSpawnedChildren(this.store, task, stage, run.id, actor.name, parsed.tasks, this.bridge.knownSecrets(), now);
      this.activity(task.id, actor, "child_tasks_spawned", `创建了 ${spawned.ids.length} 个子任务。`, now);
      return spawned;
    });
    const comment = this.store.getComment(created.commentId);
    if (comment) publishComment(comment);
    if (parsed.autoStart) {
      for (const id of created.ids) await this.startWorkflow(id, { kind: "system", name: actor.name });
    }
    await this.flushReadyWaits();
    return { taskIds: created.ids };
  }

  private async enterStage(taskId: string, taskStageId: string, actor: WorkflowActor, options?: StageEnterOptions): Promise<void> {
    const prepared = this.prepareStage(taskId, taskStageId, actor, options);
    await this.settleStageEntry(taskId, prepared, options?.deferRemote, options);
  }

  private async settleStageEntry(taskId: string, prepared: StageMaterial | null, deferRemote?: boolean, options?: StageEnterOptions): Promise<void> {
    if (!prepared || prepared.kind === "queued") {
      if (!options?.fromQueue) await this.drainIfYielded(taskId);
      return;
    }
    if (prepared.kind === "delay") {
      this.settleLaunchingExternalEvents(taskId, "started");
      if (prepared.run.wake_at && prepared.run.wake_at <= this.now().toISOString()) {
        await this.deliverStage(taskId, prepared.run.id, { kind: "system", name: "定时器" }, { summary: "定时等待已到期" });
        return;
      }
      const task = this.store.getTask(taskId);
      if (task) await this.drainWaitingSlots(task.project_id);
      return;
    }
    if (prepared.kind === "human") {
      this.settleLaunchingExternalEvents(taskId, "started");
      const task = this.store.getTask(taskId);
      if (task) await this.drainWaitingSlots(task.project_id);
      return;
    }
    await this.startPreparedAgent(prepared.run, prepared.token, deferRemote);
  }

  private async startPreparedAgent(run: StageRunRow, token: string, deferRemote?: boolean): Promise<void> {
    if (deferRemote) {
      void this.spawnAgent(run, token).catch((error: unknown) => {
        console.error("[folio] launch", error instanceof Error ? error.name : "error");
      });
      return;
    }
    await this.spawnAgent(run, token);
  }

  private async completeTimer(runId: string): Promise<void> {
    const follow = await this.exclusive(runId, async () => {
      if (this.stopped) return null;
      const current = this.store.getStageRun(runId);
      if (!current || current.status !== "waiting_timer") return null;
      const task = this.store.getTask(current.task_id);
      const stage = this.store.getTaskStage(current.task_stage_id);
      if (!task || !stage) return null;
      const next = this.store.listTaskStages(task.id).find((item) => item.position > stage.position) ?? null;
      if (!next) {
        await this.completeWorkflowTask(task.id, { kind: "system", name: "定时器" }, {
          summary: "定时等待已到期",
          stageRunId: current.id,
          followUp: "background",
        });
        return null;
      }
      return this.commitDelivery(task, current, stage, next, true, { kind: "system", name: "定时器" }, "定时等待已到期");
    });
    if (!follow) return;
    void this.settleDelivery(follow, false).catch((error: unknown) => {
      console.error("[folio] timer", error instanceof Error ? error.name : "error");
    });
  }

  private prepareStage(
    taskId: string,
    taskStageId: string,
    actor: WorkflowActor,
    options?: StageEnterOptions,
  ): StageMaterial | null {
    return this.store.transaction(() => this.prepareStageInTx(taskId, taskStageId, actor, options));
  }

  private prepareStageInTx(
    taskId: string,
    taskStageId: string,
    actor: WorkflowActor,
    options?: StageEnterOptions,
  ): StageMaterial | null {
    {
      const task = this.store.getTask(taskId);
      const stage = this.store.getActiveTaskStage(taskStageId);
      if (!task || isTaskClosed(task) || !stage || stage.task_id !== taskId) return null;
      const project = this.store.getProject(task.project_id);
      if (!project) return null;
      const now = this.stamp();
      if (options?.fromQueue && task.workflow_state !== "waiting_slot") return null;
      const rejectionJson = options?.rejectionJson ?? (task.current_stage_id === stage.id ? task.pending_stage_rejection_json ?? null : null);
      const unmet = this.unmetBlocks(taskId);
      if (unmet.length > 0) {
        this.markWaiting(task, unmet, taskStageId, rejectionJson);
        return null;
      }
      if (this.openRuns(taskId).length > 0) return null;
      const materialized = this.materializeStage(task, stage, project, actor, now, true, undefined, rejectionJson);
      if (!materialized || materialized.kind === "queued") return null;
      return materialized;
    }
  }

  private materializeStage(
    task: TaskRow,
    stage: TaskStageRow,
    project: ProjectRow,
    actor: WorkflowActor,
    now: string,
    queueWithoutRun: boolean,
    pinnedConnectionId?: string,
    rejectionJson: string | null = null,
  ): StageMaterial | null {
    const human = stage.kind === "human_only";
    const delay = stage.kind === "delay";
    const needsSlot = !human && !delay;
    const bucket = needsSlot ? stageBucket(stageLimitOf(stage)) : null;
    const admission = bucket ? stageAdmission(stageLimitOf(stage), this.slotOccupants(project.id, task.id)) : null;
    const stageFull = admission != null && !admission.ok;
    const full = needsSlot && project.max_concurrency > 0 && this.store.countRunningTasks(project.id, task.id) >= project.max_concurrency;
    // earlier_first also waits when an older same-project task is already queued, even if a slot is free.
    const yieldToBatch = !full && !stageFull && needsSlot && this.olderBatchCompetitorWaiting(task, stage);
    const yieldToEarlier = !full && !stageFull && !yieldToBatch && this.hasEarlierWaitingTask(project, task, stage, needsSlot);
    const wait = full || stageFull || yieldToEarlier || yieldToBatch;
    const slotBody = full
      ? `项目同时运行上限是 ${project.max_concurrency}，任务在排队。`
      : stageFull && bucket?.concurrencyKey
        ? `共享并发键「${bucket.concurrencyKey}」同时只能跑 ${bucket.limit} 个，当前已有 ${admission?.activeCount ?? 0} 个，任务在排队。`
      : stageFull
        ? `阶段同时运行上限是 ${bucket?.limit ?? 0}，当前已有 ${admission?.activeCount ?? 0} 个，任务在排队。`
      : yieldToBatch
        ? "同批更早的任务还没入队，任务在排队。"
        : "有更早提交的任务在等槽，任务在排队。";
    if (wait && queueWithoutRun) {
      // 失败、权限和中断写下的 blocked 不是人工受阻。原样带进 waiting_slot 后，humanBlockHeld 会把它当成人工受阻，出队和对账都清不掉，末段交付被 workflow_blocked 挡住。delay / human_only 留下的 awaiting_review 也不能留在这条队列里，否则离开定时等待后会停在待验收并误进收件箱。
      const queued = task.status === "done"
        ? "backlog"
        : this.humanBlockHeld(task)
          ? "blocked"
          : task.status === "blocked" || task.status === "awaiting_review"
            ? "in_progress"
            : task.status;
      this.store.updateTask(task.id, {
        workflow_state: "waiting_slot",
        status: queued,
        current_stage_id: stage.id,
        current_run_id: null,
        pending_stage_rejection_json: rejectionJson,
        updated_at: now,
      });
      if (task.workflow_state !== "waiting_slot") {
        this.activity(task.id, actor, "waiting_slot", slotBody);
      }
      return null;
    }
    const attempt = this.store.maxStageAttempt(stage.id) + 1;
    const runId = newId("run");
    const wakeAt = delay ? computeStageWakeAt(stage, new Date(now)) : null;
    const selection = rejectionJson ? (JSON.parse(rejectionJson) as StageRejection).candidateIndex : undefined;
    const candidateIndex = needsSlot ? selection ?? 0 : 0;
    const run: StageRunRow = {
      id: runId,
      task_id: task.id,
      task_stage_id: stage.id,
      attempt,
      kind: stage.kind,
      status: delay ? "waiting_timer" : human ? "waiting_human" : "starting",
      connection_id: delay ? null : (pinnedConnectionId ?? stage.connection_id ?? project.default_connection_id),
      paseo_agent_id: null,
      paseo_agent_title: null,
      paseo_workspace_id: null,
      paseo_endpoint_generation: null,
      workspace_created_by_folio: 0,
      workspace_creation_nonce: null,
      workspace_creation_cwd: null,
      provider: human || delay ? null : (this.candidates(stage)[candidateIndex]?.provider ?? stage.provider),
      candidate_index: candidateIndex,
      fallback_history_json: "[]",
      spawn_nonce: null,
      unreconciled_nonce: null,
      create_retry_count: 0,
      pending_switch_json: null,
      rejection_json: rejectionJson,
      cwd: delay ? null : (stage.cwd || project.default_cwd || null),
      wake_at: wakeAt,
      delivery_summary: null,
      delivered_by: null,
      last_message: null,
      error: null,
      started_at: now,
      finished_at: null,
      updated_at: now,
      auto_reject_parked: 0,
    };
    this.store.insertStageRun(run);
    this.store.bindSatisfiedWaitRun(task.id, stage.id, runId);
    this.store.updateTaskStage(stage.id, { status: "active", updated_at: now });
    const queuedStatus = task.status === "done" ? "backlog" : "in_progress";
    const progressed = delay || human ? "awaiting_review" as const : wait ? queuedStatus : "in_progress" as const;
    this.store.updateTask(task.id, {
      current_stage_id: stage.id,
      current_run_id: runId,
      workflow_state: wait ? "waiting_slot" : delay ? "waiting_timer" : human ? "waiting_human" : "running",
      // 看板上的人工受阻只改 status。进入下一阶段不能把它盖掉，否则下一段到期或交付会直接结单。
      status: this.humanBlockHeld(task) ? "blocked" : progressed,
      updated_at: now,
    });
    this.activity(task.id, actor, "stage_entered", `进入${stage.name}（第 ${attempt} 次）。`);
    this.store.appendTaskEvent({
      type: "stage.entered",
      taskId: task.id,
      projectId: task.project_id,
      stageId: stage.id,
      stageRunId: runId,
      at: now,
      payload: { stageName: stage.name, attempt, kind: stage.kind },
    });
    if (delay && wakeAt) this.activity(task.id, { kind: "system", name: "定时器" }, "stage_waiting_timer", `定时等待至 ${wakeAt}。`);
    if (wait) {
      this.activity(task.id, actor, "waiting_slot", slotBody);
      return { kind: "queued", run, token: "" };
    }
    const token = human || delay ? "" : this.issueToken(run, stage, now);
    return { kind: delay ? "delay" : human ? "human" : "agent", run, token };
  }

  private hasEarlierWaitingTask(project: ProjectRow, task: TaskRow, stage: TaskStageRow, needsSlot: boolean): boolean {
    if (!needsSlot || readSchedulingPolicy(this.store) !== "earlier_first") return false;
    const mine = stageBucket(stageLimitOf(stage));
    const competeOnProject = project.max_concurrency > 0;
    if (!competeOnProject && !mine) return false;
    const occupants = this.slotOccupants(project.id, task.id);
    return this.store.listTasksByWorkflow(project.id, "waiting_slot").some((other) => {
      if (other.id === task.id) return false;
      if (other.created_at > task.created_at || (other.created_at === task.created_at && other.id >= task.id)) return false;
      const otherStage = other.current_stage_id ? this.store.getTaskStage(other.current_stage_id) : null;
      if (!otherStage) return false;
      const otherLimit = stageBucket(stageLimitOf(otherStage));
      if (otherLimit && !stageAdmission(stageLimitOf(otherStage), occupants).ok) return false;
      const sameBucket = mine != null && otherLimit != null && mine.bucket === otherLimit.bucket;
      return competeOnProject || sameBucket;
    });
  }

  private olderBatchCompetitorWaiting(task: TaskRow, stage: TaskStageRow): boolean {
    const project = this.store.getProject(task.project_id);
    if (!project || readSchedulingPolicy(this.store) !== "earlier_first") return false;
    const mine = stageBucket(stageLimitOf(stage));
    const competeOnProject = project.max_concurrency > 0;
    if (!competeOnProject && !mine) return false;
    for (const otherId of this.batchCompetitors) {
      if (otherId === task.id) continue;
      const other = this.store.getTask(otherId);
      if (!other || other.project_id !== task.project_id || other.workflow_state !== "waiting_dependencies") continue;
      if (this.compareTaskAge(other.id, task.id) >= 0) continue;
      if (competeOnProject) return true;
      const otherStage = this.agentStageReachedThisTurn(other);
      const otherLimit = otherStage ? stageBucket(stageLimitOf(otherStage)) : null;
      if (mine && otherLimit && mine.bucket === otherLimit.bucket) return true;
    }
    return false;
  }

  private slotOccupants(projectId: string, exceptTaskId?: string): StageConcurrencyFields[] {
    return this.store.listStageSlotOccupants(projectId, exceptTaskId).map((row) => ({
      kind: row.kind,
      id: row.stage_id,
      sourceStageId: row.source_stage_id,
      maxConcurrency: row.max_concurrency,
      concurrencyKey: row.concurrency_key,
    }));
  }

  private stageBucketFull(stage: TaskStageRow, projectId: string, exceptTaskId?: string): boolean {
    const fields = stageLimitOf(stage);
    if (!stageBucket(fields)) return false;
    return !stageAdmission(fields, this.slotOccupants(projectId, exceptTaskId)).ok;
  }

  private commitDelivery(
    task: TaskRow,
    run: StageRunRow,
    stage: TaskStageRow,
    next: TaskStageRow | null,
    advance: boolean,
    actor: WorkflowActor,
    summary: string,
  ): DeliveryFollowUp {
    const now = this.stamp();
    return this.store.transaction(() => {
      const freshTask = this.store.getTask(task.id);
      const freshRun = this.store.getStageRun(run.id);
      if (!freshTask || !freshRun || freshRun.task_id !== task.id) throw new HttpError(404, "not_found", "阶段运行不存在。");
      if (freshTask.current_run_id && freshTask.current_run_id !== freshRun.id) {
        throw new HttpError(409, "not_current", "这次运行已经不是当前阶段。");
      }
      if (actor.tokenId) {
        const token = this.store.getRunToken(actor.tokenId);
        if (!token || token.revoked_at !== null || token.task_id !== task.id || token.stage_run_id !== freshRun.id) {
          throw new HttpError(401, "agent_auth", "令牌无效或已吊销。");
        }
      }
      assertTaskNotClosed(freshTask);
      this.assertCanDeliver(freshRun, actor);
      // 末段停靠要在写入和 forgetRun 之前拒绝。事务回滚盖不住内存里的跟踪。
      const ownOutageDelivery = ownUnreachableRun(freshRun, actor) && !this.store.humanBlockMarked(task.id);
      if (!next && !ownOutageDelivery && workflowCloseBlocked(this.store, freshTask, freshRun)) {
        throw new HttpError(409, "workflow_blocked", "任务受阻或已失败，不能结单。");
      }
      this.captureCachedUsage(freshRun);
      this.store.updateStageRun(freshRun.id, {
        status: "delivered",
        error: null,
        delivery_summary: summary,
        delivered_by: actor.name,
        finished_at: now,
        updated_at: now,
        auto_reject_parked: 0,
        reuse_baseline_json: null,
      });
      this.store.revokeRunTokens(freshRun.id, now);
      this.store.updateTaskStage(stage.id, { status: "delivered", updated_at: now });
      this.activity(task.id, actor, "stage_delivered", `${stage.name} 已交付。${summary ? ` ${summary}` : ""}`.trim());
      this.store.appendTaskEvent({
        type: "stage.delivered",
        taskId: freshTask.id,
        projectId: freshTask.project_id,
        stageId: stage.id,
        stageRunId: freshRun.id,
        at: now,
        payload: { stageName: stage.name, summary },
      });
      this.forgetRun(freshRun.id);
      this.store.markLaunchingEventsStarted(task.id, "started");
      let launch: DeliveryFollowUp["launch"] = null;
      let dueDelayRunId: string | null = null;
      if (next && advance) {
        const unmet = this.unmetBlocks(freshTask.id);
        if (unmet.length > 0) {
          this.markWaiting(freshTask, unmet, next.id);
        } else {
        const project = this.store.getProject(freshTask.project_id);
        if (!project) throw new HttpError(404, "not_found", "项目不存在。");
        const materialized = this.materializeStage(freshTask, next, project, actor, now, false);
        if (materialized?.kind === "agent") launch = { run: materialized.run, token: materialized.token };
        if (materialized?.kind === "delay" && materialized.run.wake_at && materialized.run.wake_at <= now) dueDelayRunId = materialized.run.id;
        }
      } else if (next) {
        const humanHeld = this.humanBlockHeld(freshTask);
        this.store.updateTask(task.id, {
          workflow_state: "waiting_human",
          ...(humanHeld ? {} : { status: "awaiting_review" as const }),
          current_stage_id: stage.id,
          updated_at: now,
        });
      } else {
        // 末段 delay 和 auto_advance=1 已由 completeWorkflowTask 直接结单。
        // 留在这里的只有显式 auto_advance=0 的末段，停下等人工验收。
        this.store.updateTask(task.id, { status: "awaiting_review", workflow_state: "waiting_human", updated_at: now });
        const note = actor.kind === "system" ? "定时等待已到期，等人类确认完成。" : "最后阶段已由代理交付，等人类确认完成。";
        this.activity(task.id, { kind: "system", name: "Folio" }, "awaiting_review", note);
      }
      this.advanceTurnGeneration(freshRun.id);
      return {
        taskId: task.id,
        projectId: task.project_id,
        stageEvent: { stageRunId: freshRun.id, summary, at: now },
        launch,
        dueDelayRunId,
      };
    });
  }

  resetRejectCount(taskId: string, actor: WorkflowActor, inputReason?: unknown): TaskRow {
    if (inputReason !== undefined && (typeof inputReason !== "string" || inputReason.length > 4000)) {
      throw new HttpError(400, "bad_field", "重置原因须为不超过 4000 字符的文字。");
    }
    const reason = inputReason?.trim();
    return this.store.transaction(() => {
      const task = this.requireTask(taskId);
      assertTaskNotClosed(task);
      this.store.updateTask(task.id, { auto_reject_count: 0, auto_reject_source_stage_id: null, updated_at: this.stamp() });
      if (task.auto_reject_count > 0) {
        this.activity(task.id, actor, "reject_count_reset", `已重置打回次数（${task.auto_reject_count} → 0）。${reason ? `原因：${reason}` : ""}`);
      }
      return this.requireTask(taskId);
    });
  }

  private async settleDelivery(follow: DeliveryFollowUp, awaitRemote: boolean, responseFinished?: Promise<boolean>): Promise<void> {
    if (follow.stageEvent) {
      emitFolioEvent({
        type: "stage_delivered",
        taskId: follow.taskId,
        stageRunId: follow.stageEvent.stageRunId,
        at: follow.stageEvent.at,
        payload: { summary: follow.stageEvent.summary },
      });
    }
    const launch = follow.launch ? this.spawnAgent(follow.launch.run, follow.launch.token) : undefined;
    this.archive.enqueue(follow.taskId, follow.stageEvent?.stageRunId ?? null, null, responseFinished, launch);
    const remote = (async () => {
      if (launch) await launch;
      if (follow.dueDelayRunId) {
        const delayRun = this.store.getStageRun(follow.dueDelayRunId);
        if (delayRun?.status === "waiting_timer") {
          try {
            await this.deliverStage(delayRun.task_id, delayRun.id, { kind: "system", name: "定时器" }, { summary: "定时等待已到期", responseFinished });
          } catch (error: unknown) {
            // 前一阶段已经提交。人工受阻时到期 delay 不能结单，但这次 409 不能把已交付的阶段报成失败。
            if (!(error instanceof HttpError) || error.status !== 409 || error.code !== "workflow_blocked") throw error;
            console.error("[folio] timer", `${error.status} ${error.code}`);
          }
        }
      }
      await this.evaluateBlockedDependents(follow.taskId);
      await this.flushReadyWaits();
      await this.drainWaitingSlots(follow.projectId);
    })();
    if (awaitRemote) {
      await remote;
      return;
    }
    void remote.catch((error: unknown) => {
      console.error("[folio] delivery", error instanceof Error ? error.name : "error");
    });
  }

  private assertExpectedRun(task: TaskRow, expectedRunId: string | null | undefined): void {
    if (expectedRunId === undefined) {
      throw new HttpError(400, "expected_run_required", "请传入当前运行节点 expectedRunId 以防止并发误操作。");
    }
    const expected = expectedRunId === "" || expectedRunId === "none" ? null : expectedRunId;
    if ((task.current_run_id ?? null) !== expected) {
      throw new HttpError(409, "stale_run", "这次运行已经不是当前阶段。");
    }
  }

  private assertStageRunAligned(task: TaskRow, stageId: string): void {
    if (!task.current_run_id) return;
    const run = this.store.getStageRun(task.current_run_id);
    if (!run || run.task_stage_id !== stageId) throw new HttpError(409, "not_current", "当前阶段和开放运行不一致。");
  }

  private noteOrphan(taskId: string, agentId: string): void {
    if (!this.store.getTask(taskId)) {
      console.warn(`[folio] 远端代理 ${agentId} 已建立，但任务 ${taskId} 已删除，未写活动。`);
      return;
    }
    try {
      this.activity(taskId, { kind: "system", name: "Folio" }, "orphan_agent", `远端代理 ${agentId} 已建立，但阶段运行已结束或被替换，令牌已吊销，未回写。`);
    } catch (error) {
      console.warn(`[folio] 远端代理 ${agentId} 已建立，但任务 ${taskId} 已删除，未写活动。`, error instanceof Error ? error.name : "error");
    }
  }

  private rememberBaseline(run: StageRunRow, error: string): void {
    const note = run.connection_id && run.paseo_agent_id ? this.agentNotes.get(`${run.connection_id}:${run.paseo_agent_id}`) : undefined;
    this.baselines.set(run.id, {
      turnId: note?.turnId ?? null,
      updatedAt: note?.updatedAt ?? this.stamp(),
      lastError: error,
      switchCount: parseHistory(run.fallback_history_json).length,
    });
  }

  private quotaFailureIsCurrent(run: StageRunRow, agent: NormalizedAgent): boolean {
    const baseline = this.baselines.get(run.id);
    if (!baseline) return true;
    const turnId = agent.activeTurn?.turnId ?? null;
    const error = agent.lastError ?? "";
    const switches = parseHistory(run.fallback_history_json).length;
    if (turnId && turnId !== baseline.turnId) return true;
    if (switches > baseline.switchCount && error !== (baseline.lastError ?? "")) return true;
    if (turnId && baseline.turnId && turnId === baseline.turnId) return false;
    if (agent.updatedAt > baseline.updatedAt && error !== (baseline.lastError ?? "")) return true;
    return false;
  }

  private faultMatches(message: string | null | undefined, provider: string | null): boolean {
    return matchFaultRule(message, provider, readModelSwitchConfig(this.store).rules) !== null;
  }

  private onObservation(event: WorkflowObservation): void | Promise<void> {
    if (this.stopped) return;
    switch (event.kind) {
      case "connection": {
        const { connectionId, generation, state } = event;
        if (state.ready && !this.observations.currentConnection(connectionId, generation)) return;
        for (const run of this.store.listStageRunsByStatus(["starting", "running", "awaiting_delivery", "waiting_human"])) {
          if (run.connection_id !== connectionId) continue;
          if (state.ready) {
            this.directoryTerminal.delete(run.id);
            if (!this.launching.has(run.id)) this.observations.clearRetry(run.id);
            void this.reconcileRun(run.id).catch((error: unknown) => this.reportReconcile(error));
          } else {
            this.markUnreachable(run, state.reason ?? "连接尚未就绪。");
          }
        }
        return;
      }
      case "directory":
        if (this.observations.currentConnection(event.connectionId, event.generation)) this.onAgents(event.connectionId, event.generation, event.agents, event.first);
        return;
      case "retry": return this.reconcileRun(event.runId);
      case "wait": return this.commitWait(event);
      case "check": return this.commitCheck(event);
    }
  }

  private reportReconcile(error: unknown): void {
    console.error("[folio] workflow reconcile", error instanceof Error ? error.name : "error");
  }

  private markUnreachable(run: StageRunRow, reason: string): void {
    const task = this.store.getTask(run.task_id);
    const fresh = this.store.getStageRun(run.id) ?? run;
    if (!task || task.current_run_id !== run.id || task.workflow_state === "waiting_slot"
      || (fresh.status !== "starting" && fresh.status !== "running")) return;
    const now = this.stamp();
    const safe = redactSensitiveText(reason.replace(/\b(?:wss?|https?):\/\/[^\s"'<>]+/gi, "[url redacted]"), this.bridge.knownSecrets());
    const prefixed = `与 Paseo 通信中断：${safe}`;
    // A lost create is already unreachable. Retarget still has to replace that
    // reason, or a later reconnect can treat the new endpoint's empty ledger as proof.
    if (fresh.paseo_unreachable_at) {
      if (reason !== RETARGETED_RUN || fresh.paseo_unreachable_reason === prefixed) return;
      this.store.updateStageRun(fresh.id, { paseo_unreachable_reason: prefixed, updated_at: now });
      return;
    }
    this.store.transaction(() => {
      if (this.humanBlockHeld(task)) this.store.noteHumanBlock(run.task_id, now);
      this.store.updateStageRun(fresh.id, { paseo_unreachable_at: now, paseo_unreachable_reason: prefixed, updated_at: now });
      this.store.updateTask(task.id, { status: "blocked", workflow_state: "blocked", updated_at: now });
      this.activity(task.id, { kind: "system", name: "Folio" }, "paseo_unreachable", "与 Paseo 通信中断，运行保持，恢复后自动查证。");
    });
    this.logRecovery(run, "unreachable", safe);
  }

  private clearUnreachable(run: StageRunRow, outcome: string, once = false): void {
    const fresh = this.store.getStageRun(run.id);
    const task = this.store.getTask(run.task_id);
    if (!fresh?.paseo_unreachable_at || !task || task.current_run_id !== run.id) return;
    const now = this.stamp();
    const body = `Paseo 通信已恢复。${outcome}`;
    const repeat = once && this.store.listActivity(task.id).some((row) => row.kind === "paseo_recovered" && row.body === body);
    this.store.transaction(() => {
      this.store.updateStageRun(run.id, { paseo_unreachable_at: null, paseo_unreachable_reason: null, updated_at: now });
      this.store.updateTask(task.id, { workflow_state: "running", status: this.humanBlockHeld(task) ? "blocked" : "in_progress", updated_at: now });
      if (!repeat) this.activity(task.id, { kind: "system", name: "Folio" }, "paseo_recovered", body);
    });
    if (!repeat) this.logRecovery(run, "recovered", outcome);
  }

  private silenceUnreachable(run: StageRunRow): void {
    const fresh = this.store.getStageRun(run.id);
    const task = this.store.getTask(run.task_id);
    if (!fresh?.paseo_unreachable_at || !task || task.current_run_id !== run.id) return;
    const now = this.stamp();
    this.store.transaction(() => {
      this.store.updateStageRun(run.id, { paseo_unreachable_at: null, paseo_unreachable_reason: null, updated_at: now });
      this.store.updateTask(task.id, { workflow_state: "running", status: this.humanBlockHeld(task) ? "blocked" : "in_progress", updated_at: now });
    });
  }

  private logRecovery(run: StageRunRow, outcome: string, reason: string): void {
    console.info(JSON.stringify({ event: "paseo_run_connection", runId: run.id, connectionId: run.connection_id, outcome, reason, at: this.stamp() }));
  }

  private observationTarget(run: StageRunRow): ObservationTarget | null {
    if (!run.connection_id || !run.paseo_agent_id) return null;
    return { runId: run.id, connectionId: run.connection_id, agentId: run.paseo_agent_id,
      candidateIndex: run.candidate_index, turnGeneration: this.turnGenerationOf(run.id) };
  }

  private requestLiveCheck(target: ObservationTarget, supersede = false, finish?: WaitReceipt): Promise<void> {
    return this.observations.verify(target, supersede, finish).then((outcome) => {
      if (outcome === "not_ready" && !this.stopped) this.observations.retry(target.runId, this.directoryRetryMs);
    });
  }

  private observedRun(runId: string): StageRunRow | null {
    const run = this.store.getStageRun(runId);
    if (!run || run.kind !== "agent" || run.auto_reject_parked === 1 || !OPEN_RUN_STATUS[run.status]) return null;
    const task = this.store.getTask(run.task_id);
    return task?.current_run_id === runId && task.workflow_state !== "waiting_slot" && !isTaskClosed(task) ? run : null;
  }

  private ownsObservation(run: StageRunRow, ticket: ObservationTicket): boolean {
    return this.observations.current(ticket) && this.matchesSessionBinding(run, ticket)
      && run.candidate_index === ticket.candidateIndex && this.turnGenerationOf(run.id) === ticket.turnGeneration;
  }

  private matchesSessionBinding(run: StageRunRow, ticket: ObservationTarget): boolean {
    return this.runOnCurrentEndpoint(run)
      && run.connection_id === ticket.connectionId && run.paseo_agent_id === ticket.agentId;
  }

  private captureUsage(run: StageRunRow, usage: AgentUsageDto, updatedAt?: string, usageScopeKey?: string | null): void {
    const current = this.store.getStageRun(run.id);
    if (!current || current.paseo_agent_id !== run.paseo_agent_id || current.connection_id !== run.connection_id
      || current.paseo_endpoint_generation !== run.paseo_endpoint_generation || !this.runOnCurrentEndpoint(current)
      || !OPEN_RUN_STATUS[current.status] || this.store.getTask(run.task_id)?.current_run_id !== current.id) return;
    const history = updateUsageHistory(current, { usage, updatedAt, observedAt: this.stamp(), usageScopeKey: usageScopeKey ?? null });
    if (history) this.store.updateStageRun(current.id, { usage_json: history, updated_at: current.updated_at });
  }

  private captureCachedUsage(run: StageRunRow): void {
    if (!run.connection_id || !run.paseo_agent_id) return;
    const snapshot = this.bridge.cachedAgent(run.connection_id, run.paseo_agent_id);
    if (snapshot?.lastUsage) this.captureUsage(run, snapshot.lastUsage, snapshot.updatedAt, snapshot.usageScopeKey ?? null);
  }

  private async commitWait({ ticket, serial, answer }: Extract<WorkflowObservation, { kind: "wait" }>): Promise<void> {
    const run = this.observedRun(ticket.runId);
    if (!run) return;
    // Cumulative counters belong to the session binding, not to the check
    // sequence or to the prompt that happened to end. Execution still needs both.
    if (answer.ok && answer.value.lastUsage && this.matchesSessionBinding(run, ticket)
      && this.observations.currentConnection(ticket.connectionId, ticket.generation)) {
      this.captureUsage(run, answer.value.lastUsage, answer.value.usageUpdatedAt, answer.value.usageScopeKey ?? null);
    }
    if (!this.ownsObservation(run, ticket) || this.watches.get(run.id)?.serial !== serial) {
      // The wait already ended. A generation change used to return here without arming another
      // check, and the run stayed in `tracked`, so a later startup scan skipped it too.
      if (this.watches.get(run.id)?.serial === serial) {
        this.tracked.delete(run.id);
        if (!answer.ok) {
          const fresh = this.observedRun(run.id);
          if (fresh && this.runOnCurrentEndpoint(fresh) && (fresh.status === "starting" || fresh.status === "running")
            && !this.observations.verifying(fresh.id) && !this.observations.retryPending(fresh.id)) {
            this.holdForRecovery(fresh, answer.reason, answer.unreachable);
          }
        }
      }
      return;
    }
    if (!answer.ok) {
      await this.exclusive(run.id, async () => {
        if (this.stopped) return;
        const fresh = this.observedRun(run.id);
        if (!fresh || !this.ownsObservation(fresh, ticket) || this.watches.get(run.id)?.serial !== serial) return;
        this.holdForRecovery(fresh, answer.reason, answer.unreachable);
      });
    } else if (run.reuse_baseline_json && answer.value.status !== "timeout") {
      await this.requestLiveCheck(ticket, false, answer.value);
    } else {
      await this.onTerminal(ticket, answer.value, serial);
    }
    if (!this.stopped && this.watches.get(run.id)?.serial === serial && this.ownsObservation(run, ticket)) this.tracked.delete(run.id);
  }

  private async commitCheck({ ticket, answer, finish }: Extract<WorkflowObservation, { kind: "check" }>): Promise<void> {
    let receipt: WaitReceipt | null = null;
    let settlesStart = false;
    await this.exclusive(ticket.runId, async () => {
      if (this.stopped) return;
      const run = this.observedRun(ticket.runId);
      if (!run) return;
      if (answer.ok && answer.value?.id === ticket.agentId && answer.value.lastUsage && this.matchesSessionBinding(run, ticket)
        && this.observations.currentConnection(ticket.connectionId, ticket.generation)) {
        this.captureUsage(run, answer.value.lastUsage, answer.value.updatedAt, answer.value.usageScopeKey ?? null);
      }
      if (!this.ownsObservation(run, ticket)) {
        // A newer check suppresses another read only while that check or its retry is still
        // outstanding. A finished check whose retry was lost has to be replaced, or the outage sticks.
        const abandoned = Boolean(run.paseo_unreachable_at)
          && !this.observations.verifying(run.id) && !this.observations.retryPending(run.id);
        if (abandoned || !this.observations.newerCheck(ticket)) {
          const target = this.observationTarget(run);
          if (target && this.runOnCurrentEndpoint(run)) {
            void this.requestLiveCheck(target);
          }
        }
        return;
      }
      if (!answer.ok) {
        this.holdForRecovery(run, answer.reason, answer.unreachable);
        return;
      }
      const agent = answer.value;
      const stale = () => {
        const directory = this.bridge.cachedAgent(ticket.connectionId, ticket.agentId);
        return agent && directory && agent.updatedAt < directory.updatedAt;
      };
      if (stale()) {
        // A current request can still return a snapshot older than one already received.
        this.observations.retry(run.id, this.directoryRetryMs);
        return;
      }
      const pendingContinue = parsePendingSwitch(run.pending_switch_json);
      if (agent && pendingContinue?.transport === "continue" && pendingContinue.phase !== "intent") {
        await this.settleObservedProviderContinue(run, agent, pendingContinue);
        return;
      }
      if (agent && this.needsCommentTurnProof(run, agent)) {
        const proof = await this.observations.openingPrompt(ticket.connectionId, agent, run.paseo_endpoint_generation ?? 0);
        const fresh = this.observedRun(run.id);
        if (this.stopped || !fresh || !this.ownsObservation(fresh, ticket)) return;
        if (stale()) {
          if (!this.observations.newerCheck(ticket)) this.observations.retry(run.id, this.directoryRetryMs);
          return;
        }
        // A directory status alone does not distinguish a comment turn from a human resume.
        const messageId = proof.ok ? proof.value?.messageId : null;
        if (!messageId) {
          if (!this.observations.newerCheck(ticket)) this.observations.retry(run.id, this.directoryRetryMs);
          return;
        }
        if (this.observations.newerCheck(ticket)) return;
        this.unresolvedCommentProofs.delete(run.id);
        this.observations.clearRetry(run.id);
        if (this.store.hasCommentTurnDispatch(fresh, messageId)) {
          this.observations.accept(ticket, agent);
          this.noteAgent(ticket.connectionId, agent, run.candidate_index);
          return;
        }
      }
      const baseline = run.reuse_baseline_json ? JSON.parse(run.reuse_baseline_json) as ReuseBaseline : null;
      let turnId = agent?.activeTurn?.turnId ?? null;
      if (baseline && agent && !agent.archivedAt && agent.pendingPermissions.length === 0
        && (agent.status === "unknown" || (turnId && turnId === baseline.turnId))) {
        this.observations.retry(run.id, this.directoryRetryMs);
        return;
      }
      if (baseline && agent && !agent.archivedAt && !(agent.status === "closed" && agent.resumable === false)
        && (agent.status === "error" || agent.status === "idle" || agent.status === "closed" || agent.pendingPermissions.length > 0)) {
        // Authority over session status is not authority over which prompt
        // ended. Only the exact admitted dispatch may change this run's state.
        const messageId = baseline.messageId ?? (run.spawn_nonce && reuseMessageId(run.id, run.spawn_nonce));
        const proof = messageId && run.paseo_endpoint_generation != null
          ? await this.observations.matchPromptTurn(ticket.connectionId, ticket.agentId, messageId,
            { kind: "observed", previousTurnId: baseline.turnId, snapshot: agent }, run.paseo_endpoint_generation)
          : null;
        const fresh = this.observedRun(run.id);
        if (this.stopped || !fresh || !this.ownsObservation(fresh, ticket)) return;
        if (!proof?.ok || !proof.value || stale()) {
          this.observations.retry(run.id, this.directoryRetryMs);
          return;
        }
        turnId = proof.value;
        this.store.updateStageRun(run.id, { reuse_baseline_json: null, updated_at: this.stamp() });
      }
      this.observations.clearRetry(run.id);
      if (!agent) return this.failSession(run, "missing");
      if (agent.archivedAt) return this.failSession(run, "archived");
      if (agent.status === "closed" && agent.resumable === false) return this.failSession(run, "not_resumable");
      settlesStart = run.status === "starting";
      this.clearUnreachable(run, agent.status === "closed" ? "原代理进程已回收，持久会话仍可继续。"
        : agent.pendingPermissions.length > 0 ? "原代理正在等待权限。"
        : agent.status === "idle" ? "原代理已停止，等待交付。" : agent.status === "error" ? "原代理报告执行报错。" : "继续跟踪原代理。");
      this.observations.accept(ticket, agent);
      if (run.connection_id) this.noteAgent(run.connection_id, agent, run.candidate_index);
      const pending = agent.pendingPermissions[0];
      const lastMessage = finish && !finish.finalActivity && finish.status === agent.status
        && (finish.turnId === turnId || (!baseline && finish.turnId == null)) && (finish.status !== "error" || finish.error === agent.lastError)
        ? finish.lastMessage : null;
      if (pending) {
        this.resumeRun(run, false);
        this.parkPermission(run, pending.title ?? "需要人在 Paseo 里处理权限。");
        this.follow(run.id);
      } else if (agent.status === "closed") {
        this.parkIdle(run, true);
      } else if (agent.status === "idle") {
        if (lastMessage) this.store.updateStageRun(run.id, { last_message: redactSensitiveText(lastMessage, this.bridge.knownSecrets()), updated_at: this.stamp() });
        if (run.status !== "awaiting_delivery" || run.paseo_unreachable_at) this.parkIdle(run);
      } else if (agent.status === "error") {
        receipt = { status: "error", error: agent.lastError, lastMessage, turnId };
      } else {
        if (run.paseo_unreachable_at || run.status !== "running" || this.store.getTask(run.task_id)?.workflow_state === "blocked") {
          this.resumeRun(run, false);
        }
        this.follow(run.id);
      }
    });
    if (receipt) await this.onTerminal(ticket, receipt, null, true);
    if (settlesStart && !this.stopped) this.settleLaunchingEvents();
  }

  private async recoverStarting(run: StageRunRow, connectionId: string): Promise<void> {
    if (this.stopped) return;
    if (run.reuse_dispatch_json) {
      await this.reconcileReuse(run, connectionId);
      return;
    }
    const stage = this.store.getTaskStage(run.task_stage_id);
    const task = this.store.getTask(run.task_id);
    if (!stage || !task) {
      this.failRun(run, "阶段已经不在，无法对账这次运行。");
      return;
    }
    const deferred = this.deferredTokens.get(run.id);
    if (!run.spawn_nonce && (deferred || run.paseo_unreachable_at || task.reuse_stage_agent === 1)) {
      const pending = parsePendingSwitch(run.pending_switch_json);
      if (pending) {
        await this.continuePendingSwitch(run, stage, task, pending);
        return;
      }
      const token = deferred ?? this.store.transaction(() => {
        this.store.revokeRunTokens(run.id, this.stamp());
        return this.issueToken(run, stage, this.stamp());
      });
      this.deferredTokens.set(run.id, token);
      await this.spawnAgent(run, token);
      return;
    }
    const answer = await this.observations.directory(connectionId);
    if (this.stopped || !this.runIsCurrent(run.id, "starting", run.candidate_index)) return;
    if (!answer.ok) {
      this.holdForRecovery(this.store.getStageRun(run.id) ?? run, answer.reason, answer.unreachable);
      return;
    }
    const fresh = this.store.getStageRun(run.id) ?? run;
    if (fresh.spawn_nonce !== run.spawn_nonce || fresh.connection_id !== connectionId || this.launching.has(fresh.id)) return;
    if (fresh.spawn_nonce && !this.runOnCurrentEndpoint(fresh)) {
      this.markUnreachable(fresh, RETARGETED_RUN);
      return;
    }
    const pending = parsePendingSwitch(fresh.pending_switch_json);
    const remote = matchSpawn(answer.value, fresh, pending);
    const tokens = this.store.activeRunTokens(fresh.id);
    const tokenOk = pending ? tokens.some((row) => row.id === pending.newTokenId) : tokens.length > 0;
    if (remote) {
      if (tokenOk) this.adoptMatchedStart(fresh, remote);
      return;
    }
    if (!remote && tokenOk) {
      if (isUnreconciledRun(fresh)) {
        this.silenceUnreachable(fresh);
        this.observations.clearRetry(fresh.id);
        return;
      }
      const seen = (this.missingStartProbes.get(fresh.id) ?? 0) + 1;
      this.missingStartProbes.set(fresh.id, seen);
      if (seen < this.missingStartRetries) {
        this.observations.retry(fresh.id, this.directoryRetryMs);
        return;
      }
      this.observations.clearRetry(fresh.id);
      await this.reconcileMissingSpawn(fresh);
      return;
    }
    this.missingStartProbes.delete(fresh.id);
    if (!remote && pending) {
      await this.continuePendingSwitch(fresh, stage, task, pending);
      return;
    }
    const prepared = this.store.transaction(() => {
      const fresh = this.store.getStageRun(run.id);
      const freshTask = fresh ? this.store.getTask(fresh.task_id) : null;
      const freshStage = fresh ? this.store.getTaskStage(fresh.task_stage_id) : null;
      const project = freshTask ? this.store.getProject(freshTask.project_id) : null;
      if (!fresh || !freshTask || !freshStage || !project) return null;
      if (fresh.status !== "starting" || freshTask.current_run_id !== fresh.id) return null;
      const now = this.stamp();
      this.store.revokeRunTokens(fresh.id, now);
      this.store.updateStageRun(fresh.id, { status: "canceled", finished_at: now, updated_at: now, reuse_baseline_json: null });
      this.advanceTurnGeneration(fresh.id);
      this.forgetRun(fresh.id);
      // Stay on this run's host. A later project default must not receive the rebuilt agent.
      return this.materializeStage(
        freshTask,
        freshStage,
        project,
        { kind: "system", name: "Folio" },
        now,
        false,
        fresh.connection_id || connectionId,
        fresh.rejection_json ?? null,
      );
    });
    if (prepared?.kind === "human") return;
    if (!prepared || prepared.kind === "queued") {
      await this.drainIfYielded(run.task_id);
      return;
    }
    if (prepared.kind === "agent") {
      await this.spawnAgent(prepared.run, prepared.token);
      return;
    }
    if (prepared.run.wake_at && prepared.run.wake_at <= this.stamp()) {
      await this.deliverStage(prepared.run.task_id, prepared.run.id, { kind: "system", name: "定时器" }, { summary: "定时等待已到期" });
    }
  }

  private adoptMatchedStart(run: StageRunRow, found: NormalizedAgent): boolean {
    const connection = run.connection_id ? this.store.getConnection(run.connection_id) : null;
    if (!sameEndpoint(run, connection) || matchSpawn([found], run, parsePendingSwitch(run.pending_switch_json))?.id !== found.id) return false;
    return this.bindStartedAgent(run, found.id, found.title, {
      ...spawnWorkspaceBinding(run, found.workspaceId),
      paseo_endpoint_generation: connection.endpoint_generation,
    }, found);
  }

  // A spawn identity (ACK or nonce match) locates the remote agent. Once a run
  // has lost communication, only a live check may change its execution state.
  private bindStartedAgent(
    run: StageRunRow,
    agentId: string,
    title: string | null,
    binding: Partial<Pick<StageRunRow, "paseo_workspace_id" | "paseo_endpoint_generation" | "workspace_created_by_folio" | "workspace_creation_cwd" | "cwd">>,
    found?: NormalizedAgent,
  ): boolean {
    const now = this.stamp();
    const adopted = this.store.transaction(() => {
      const current = this.store.getStageRun(run.id);
      if (!current || current.paseo_agent_id || !this.runIsCurrent(run.id, "starting", run.candidate_index)
        || current.connection_id !== run.connection_id || current.spawn_nonce !== run.spawn_nonce) return false;
      const connection = current.connection_id ? this.store.getConnection(current.connection_id) : null;
      if (!sameEndpoint(current, connection)) return false;
      const switchPlan = parsePendingSwitch(current.pending_switch_json);
      const tokens = this.store.activeRunTokens(current.id);
      const tokenOk = switchPlan ? tokens.some((row) => row.id === switchPlan.newTokenId) : tokens.length > 0;
      if (!tokenOk) return false;
      const recoveredHandoff = switchPlan && !current.handoff_json ? this.handoffFromPendingSwitch(current, switchPlan, now) : null;
      const history = parseHistory(current.fallback_history_json);
      if (switchPlan) {
        const switchReason = recoveredHandoff?.reason ?? switchPlan.reason;
        history.push(respawnHistory(current.provider ?? "", switchPlan, switchReason, now));
        rememberModelSwitchEvent(this.store, {
          outcome: "switched",
          taskId: current.task_id,
          stageName: this.store.getTaskStage(current.task_stage_id)?.name ?? "",
          fromProvider: current.provider ?? "",
          toProvider: switchPlan.targetProvider,
          source: switchPlan.source,
          mode: "respawn",
          ruleId: switchPlan.ruleId,
          ruleName: switchPlan.ruleName,
          reasonCode: "switched",
          errorExcerpt: switchReason,
        }, now, this.bridge.knownSecrets());
        for (const row of tokens) {
          if (row.id !== switchPlan.newTokenId) this.store.revokeRunToken(row.id, now);
        }
      }
      const snapshot = found ?? this.bridge.cachedAgent(connection.id, agentId);
      const usageHistory = updateUsageHistory({ ...current, ...binding, paseo_agent_id: agentId }, snapshot?.lastUsage
        ? { usage: snapshot.lastUsage, updatedAt: snapshot.updatedAt, observedAt: now } : null);
      this.store.updateStageRun(current.id, {
        ...(current.paseo_unreachable_at ? {} : { status: "running" as const, ...(switchPlan ? {} : { started_at: now }) }),
        paseo_agent_id: agentId,
        paseo_agent_title: title,
        unreconciled_nonce: null,
        ...binding,
        provider: switchPlan?.targetProvider ?? current.provider,
        agent_token_id: switchPlan?.newTokenId ?? tokens[0]?.id ?? null,
        reuse_baseline_json: null,
        candidate_index: switchPlan?.targetCandidateIndex ?? current.candidate_index,
        fallback_history_json: JSON.stringify(history),
        pending_switch_json: null,
        ...(usageHistory ? { usage_json: usageHistory } : {}),
        ...(recoveredHandoff ? { handoff_json: JSON.stringify(recoveredHandoff) } : {}),
        updated_at: now,
      });
      if (current.connection_id) {
        this.store.confirmPendingStagePrompt(current.id, now, {
          connectionId: current.connection_id,
          endpointGeneration: binding.paseo_endpoint_generation ?? current.paseo_endpoint_generation ?? 0,
          agentId,
        });
      }
      if (!current.paseo_unreachable_at) {
        const task = this.store.getTask(current.task_id);
        this.store.updateTask(current.task_id, {
          workflow_state: "running",
          ...(task && this.humanBlockHeld(task) ? {} : { status: "in_progress" as const }),
          updated_at: now,
        });
      }
      if (switchPlan) this.advanceTurnGeneration(current.id);
      return true;
    });
    if (!adopted) return false;
    this.deferredTokens.delete(run.id);
    this.missingStartProbes.delete(run.id);
    this.settleLaunchingEvents();
    this.followCreated(run.id);
    return true;
  }

  private finishCreate(
    expected: StageRunRow,
    connectionId: string,
    nonce: string,
    generation: number,
    placement: WorkspacePlacement,
    token: string,
    outcome: CommandOutcome<CreatedAgent & { endpointGeneration: number }>,
  ): boolean {
    const run = this.store.getStageRun(expected.id);
    const current = run?.spawn_nonce === nonce && run.connection_id === connectionId
      && this.runIsCurrent(run.id, "starting", expected.candidate_index);
    if (current && !this.runOnCurrentEndpoint(run)) {
      // The edited connection no longer observes this spawn. Keep its nonce,
      // token and slot; even a late "not sent" classification must not re-arm it on the new host.
      this.markUnreachable(run, RETARGETED_RUN);
      return false;
    }
    if (outcome.kind !== "accepted") {
      if (current && !this.stopped) {
        if (outcome.kind === "rejected" && !this.observations.currentConnection(connectionId, generation)) {
          this.observations.retry(run.id, this.directoryRetryMs);
        } else {
          this.handleCreateFailure(run, outcome, token, placement);
        }
      }
      return false;
    }
    const created = outcome.value;
    if (current && created.endpointGeneration !== (run.paseo_endpoint_generation ?? 0)) {
      this.markUnreachable(run, RETARGETED_RUN);
      return false;
    }
    if (current && this.acceptedSpawn(connectionId, created.agentId, nonce)) {
      const sameGeneration = !this.stopped && this.observations.currentConnection(connectionId, generation);
      if (!sameGeneration) this.markUnreachable(run, "创建回执跨连接代，等待查证。");
      if (this.bindStartedAgent(run, created.agentId, created.title, this.workspaceBinding(run, created, placement))) return true;
    }
    if (run?.paseo_agent_id !== created.agentId) this.noteOrphan(expected.task_id, created.agentId);
    return false;
  }

  private claimDirectoryStarts(connectionId: string, agents: NormalizedAgent[]): void {
    for (const run of this.store.listStageRunsByStatus(["starting"])) {
      if (this.launching.has(run.id)) continue;
      if (run.connection_id !== connectionId || run.paseo_agent_id || run.reuse_dispatch_json) continue;
      const task = this.store.getTask(run.task_id);
      if (!task || task.current_run_id !== run.id) continue;
      const pending = parsePendingSwitch(run.pending_switch_json);
      const remote = matchSpawn(agents, run, pending);
      if (!remote) continue;
      this.adoptMatchedStart(run, remote);
    }
  }

  private noteUnreconciledSpawn(run: StageRunRow, body = UNRECONCILED_SPAWN_BODY): void {
    const current = this.store.getStageRun(run.id) ?? run;
    let releasedSlot = false;
    if (current.status === "starting" && !current.paseo_agent_id && current.spawn_nonce && current.unreconciled_nonce !== current.spawn_nonce) {
      this.store.updateStageRun(current.id, { unreconciled_nonce: current.spawn_nonce, updated_at: this.stamp() });
      releasedSlot = true;
    }
    if (!this.store.listActivity(run.task_id).some((row) => row.kind === UNRECONCILED_SPAWN_KIND && row.body === body)) {
      this.activity(run.task_id, { kind: "system", name: "Folio" }, UNRECONCILED_SPAWN_KIND, body);
    }
    if (releasedSlot) {
      const task = this.store.getTask(current.task_id);
      if (task) void this.drainWaitingSlots(task.project_id);
    }
  }

  // A directory miss is not proof the create never landed. Retry only after the
  // host ledger says so twice; anything else stays on the original nonce.
  private async reconcileMissingSpawn(run: StageRunRow): Promise<void> {
    if (this.stopped || this.launching.has(run.id) || this.createConfirms.has(run.id)) return;
    const fresh = this.store.getStageRun(run.id) ?? run;
    if (!this.sameMissingSpawn(fresh, run)) return;
    const ledger = await this.readCreationLedger(fresh);
    if (!this.sameMissingSpawn(this.store.getStageRun(run.id), run)) return;
    await this.applyCreationLedger(fresh, ledger, "first");
  }

  private async finishCreateConfirm(runId: string, nonce: string): Promise<void> {
    if (this.stopped || this.launching.has(runId)) return;
    const run = this.store.getStageRun(runId);
    if (!run || run.spawn_nonce !== nonce || !this.sameMissingSpawn(run, run)) return;
    // A generation bump makes the old snapshot unready. Record retarget before that,
    // or the lost create stays parked on the transport error and can be retried later.
    if (!this.runOnCurrentEndpoint(run)) {
      this.markUnreachable(run, RETARGETED_RUN);
      return;
    }
    if (!run.connection_id || !this.observations.ready(run.connection_id)) {
      this.holdForRecovery(run, "连接尚未就绪。");
      return;
    }
    const answer = await this.observations.directory(run.connection_id);
    const fresh = this.store.getStageRun(runId);
    if (!fresh || !this.sameMissingSpawn(fresh, run)) return;
    if (!answer.ok) {
      this.holdForRecovery(fresh, answer.reason, answer.unreachable);
      return;
    }
    const remote = matchSpawn(answer.value, fresh, parsePendingSwitch(fresh.pending_switch_json));
    if (remote) {
      this.adoptMatchedStart(fresh, remote);
      return;
    }
    const ledger = await this.readCreationLedger(fresh);
    if (!this.sameMissingSpawn(this.store.getStageRun(runId), run)) return;
    await this.applyCreationLedger(fresh, ledger, "confirm");
  }

  private async applyCreationLedger(run: StageRunRow, ledger: LedgerRead, pass: "first" | "confirm"): Promise<void> {
    if (ledger.kind === "not_live") {
      if (ledger.retargeted) this.markUnreachable(run, RETARGETED_RUN);
      else this.holdForRecovery(run, "连接尚未就绪，没有核对创建账本。");
      return;
    }
    if (ledger.kind === "unknown") {
      this.holdForRecovery(run, "创建账本结果未知，未重新创建。");
      return;
    }
    if (ledger.kind === "unsupported") {
      await this.reconcileWithoutLedger(run);
      return;
    }
    if (ledger.kind === "in_progress") {
      this.clearUnreachable(run, "远端创建仍在进行，继续等待原代理，未重新创建。", true);
      this.observations.retry(run.id, this.createConfirmDelaysMs[0] ?? 3_000);
      return;
    }
    if (ledger.kind === "completed") {
      await this.settleCompletedCreation(run, ledger.snapshot);
      return;
    }
    if (ledger.kind === "failed") {
      this.settleFailedCreation(run, ledger.snapshot);
      return;
    }
    if (pass === "first") {
      this.scheduleCreateConfirm(run);
      return;
    }
    const fresh = this.store.getStageRun(run.id) ?? run;
    if ((fresh.create_retry_count ?? 0) >= MAX_CREATE_RETRIES) {
      this.exhaustCreateRetries(fresh);
      return;
    }
    await this.retryMissingCreate(fresh);
  }

  private async reconcileWithoutLedger(run: StageRunRow): Promise<void> {
    if (!run.connection_id || run.paseo_endpoint_generation == null) {
      this.markSpawnUnreconciled(run, UNRECONCILED_UNSUPPORTED_BODY);
      return;
    }
    try {
      const agents = await this.bridge.listArchivedAgents(run.connection_id, run.paseo_endpoint_generation);
      const fresh = this.store.getStageRun(run.id);
      if (!fresh || !this.sameMissingSpawn(fresh, run)) return;
      const found = matchSpawn(agents, fresh, parsePendingSwitch(fresh.pending_switch_json));
      if (!found) {
        this.markSpawnUnreconciled(fresh, UNRECONCILED_UNSUPPORTED_BODY);
        return;
      }
      if (found.archivedAt) {
        this.failSession(fresh, "archived");
        return;
      }
      this.adoptMatchedStart(fresh, found);
    } catch (error) {
      const fresh = this.store.getStageRun(run.id) ?? run;
      if (error instanceof IncompleteArchiveDirectory) {
        this.markSpawnUnreconciled(fresh, UNRECONCILED_UNSUPPORTED_BODY);
        return;
      }
      const reason = error instanceof Error ? error.message : "含归档目录无法完整读取。";
      this.holdForRecovery(fresh, reason, commandLooksUnreachable(error));
    }
  }

  private async settleCompletedCreation(run: StageRunRow, snapshot: CreationLedgerSnapshot): Promise<void> {
    const agentId = snapshot.agentId;
    if (!agentId || !run.connection_id) {
      this.failSession(run, "missing");
      return;
    }
    try {
      const agent = await this.bridge.inspectLive(run.connection_id, agentId);
      const fresh = this.store.getStageRun(run.id);
      if (!fresh || !this.sameMissingSpawn(fresh, run)) return;
      if (!agent) {
        this.failSession(fresh, "missing");
        return;
      }
      if (agent.archivedAt) {
        this.failSession(fresh, "archived");
        return;
      }
      this.clearUnreachable(fresh, "远端创建已完成，继续跟踪原代理。");
      const bound = this.store.getStageRun(fresh.id) ?? fresh;
      if (!this.sameMissingSpawn(bound, run)) return;
      const connection = this.store.getConnection(run.connection_id);
      this.bindStartedAgent(bound, agent.id, agent.title, {
        ...spawnWorkspaceBinding(bound, agent.workspaceId),
        paseo_endpoint_generation: connection?.endpoint_generation ?? bound.paseo_endpoint_generation,
      }, agent);
    } catch (error) {
      const fresh = this.store.getStageRun(run.id) ?? run;
      const message = error instanceof Error ? error.message : "";
      if (/no longer exists/i.test(message)) {
        this.failSession(fresh, "missing");
        return;
      }
      this.holdForRecovery(fresh, message || "无法核实已完成的创建。", commandLooksUnreachable(error));
    }
  }

  private settleFailedCreation(run: StageRunRow, snapshot: CreationLedgerSnapshot): void {
    if (snapshot.outcomeUnknown) {
      this.markSpawnUnreconciled(run, UNRECONCILED_UNKNOWN_OUTCOME_BODY);
      return;
    }
    const reason = snapshot.error?.trim() || "远端创建失败。";
    if (workspaceLost(reason) && !snapshot.agentId) {
      void this.fallbackFailedPlainCreate(run, reason);
      return;
    }
    if (workspaceLost(reason)) {
      this.failSession(run, "invalid_workspace", reason);
      return;
    }
    this.failRun(run, reason);
  }

  private async fallbackFailedPlainCreate(run: StageRunRow, reason: string): Promise<void> {
    const fresh = this.store.getStageRun(run.id) ?? run;
    if (fresh.paseo_agent_id || fresh.status !== "starting" || !this.runIsCurrent(fresh.id, "starting", fresh.candidate_index)) return;
    const task = this.store.getTask(fresh.task_id);
    const stage = this.store.getTaskStage(fresh.task_stage_id);
    if (!task || !stage) {
      this.failSession(fresh, "invalid_workspace", reason);
      return;
    }
    const placement = await this.resolveSharedWorkspace(task, stage, fresh);
    const current = this.store.getStageRun(fresh.id) ?? fresh;
    if (current.paseo_agent_id || !this.runIsCurrent(current.id, "starting", current.candidate_index)) return;
    if (!placement || placement.mode !== "reuse" || !placement.plain) {
      this.failSession(current, "invalid_workspace", reason);
      return;
    }
    this.schedulePlainFallback(current, placement.workspaceId, reason);
  }

  private exhaustCreateRetries(run: StageRunRow): void {
    const fresh = this.store.getStageRun(run.id);
    if (!fresh || !this.sameMissingSpawn(fresh, run)) return;
    this.failRun(fresh, `${CREATE_RETRY_EXHAUSTED}请打回当前或更早阶段重做。`);
  }

  private async retryMissingCreate(run: StageRunRow): Promise<void> {
    if (this.stopped || this.launching.has(run.id)) return;
    const fresh = this.store.getStageRun(run.id);
    if (!fresh || !this.sameMissingSpawn(fresh, run) || !this.runOnCurrentEndpoint(fresh)) {
      if (fresh && !this.runOnCurrentEndpoint(fresh)) this.markUnreachable(fresh, RETARGETED_RUN);
      return;
    }
    const pending = parsePendingSwitch(fresh.pending_switch_json);
    const stage = this.store.getTaskStage(fresh.task_stage_id);
    const task = this.store.getTask(fresh.task_id);
    if (!stage || !task) return;
    this.clearCreateConfirm(fresh.id);
    if (pending?.targetProvider) {
      await this.continuePendingSwitch(fresh, stage, task, pending, false, true);
      return;
    }
    await this.spawnAgent(fresh, this.deferredTokens.get(fresh.id) ?? "", true);
  }

  private markSpawnUnreconciled(run: StageRunRow, body: string): void {
    const fresh = this.store.getStageRun(run.id) ?? run;
    if (!this.sameMissingSpawn(fresh, run)) return;
    this.clearUnreachable(fresh, "未能自动重试，已保留原令牌等待核实。", true);
    this.noteUnreconciledSpawn(fresh, body);
  }

  private sameMissingSpawn(current: StageRunRow | null | undefined, expected: StageRunRow): boolean {
    return Boolean(current && current.spawn_nonce && current.spawn_nonce === expected.spawn_nonce && !current.paseo_agent_id
      && this.runIsCurrent(current.id, "starting", expected.candidate_index) && current.connection_id === expected.connection_id);
  }

  private async readCreationLedger(run: StageRunRow): Promise<LedgerRead> {
    if (!run.connection_id || !run.spawn_nonce) return { kind: "unknown" };
    const connection = this.store.getConnection(run.connection_id);
    if (!connection || connection.endpoint_generation !== (run.paseo_endpoint_generation ?? 0)) {
      return { kind: "not_live", retargeted: true };
    }
    try {
      const result = await this.bridge.inspectCreation(run.connection_id, `${run.id}:${run.spawn_nonce}`, connection.endpoint_generation);
      if (!result.supported) return { kind: "unsupported" };
      if (result.error && !result.snapshot) return { kind: "unknown" };
      if (!result.snapshot) return { kind: "absent" };
      if (result.snapshot.phase === "failed") return { kind: "failed", snapshot: result.snapshot };
      if (result.snapshot.phase === "completed") return { kind: "completed", snapshot: result.snapshot };
      if (IN_PROGRESS_PHASES[result.snapshot.phase]) return { kind: "in_progress" };
      return { kind: "unknown" };
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "";
      const message = error instanceof Error ? error.message : "";
      if (code === "not_live" && /端点已变/.test(message)) return { kind: "not_live", retargeted: true };
      if (code === "not_live") return { kind: "not_live", retargeted: false };
      return { kind: "unknown" };
    }
  }

  private scheduleCreateConfirm(run: StageRunRow): void {
    const nonce = run.spawn_nonce;
    if (!nonce || this.stopped) return;
    const existing = this.createConfirms.get(run.id);
    if (existing?.nonce === nonce) return;
    if (existing) clearTimeout(existing.timer);
    const count = run.create_retry_count ?? 0;
    const delay = this.createConfirmDelaysMs[Math.min(count, this.createConfirmDelaysMs.length - 1)] ?? DEFAULT_CREATE_CONFIRM_DELAYS_MS[0]!;
    const timer = setTimeout(() => {
      const current = this.createConfirms.get(run.id);
      if (current?.timer === timer) this.createConfirms.delete(run.id);
      void this.finishCreateConfirm(run.id, nonce).catch((error: unknown) => this.reportReconcile(error));
    }, delay);
    timer.unref?.();
    this.createConfirms.set(run.id, { nonce, timer });
  }

  private clearCreateConfirm(runId: string): void {
    const pending = this.createConfirms.get(runId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.createConfirms.delete(runId);
  }

  private clearCreateConfirms(): void {
    for (const pending of this.createConfirms.values()) clearTimeout(pending.timer);
    this.createConfirms.clear();
  }

  private handoffFromPendingSwitch(run: StageRunRow, pending: PendingSwitch, switchedAt: string): ModelRespawnHandoff {
    const secrets = this.bridge.knownSecrets();
    return {
      kind: "model_switch_respawn",
      fromProvider: run.provider ?? "",
      toProvider: pending.targetProvider,
      fromCandidateIndex: run.candidate_index,
      toCandidateIndex: pending.targetCandidateIndex,
      reason: redactSensitiveText(pending.reason, secrets, "model_handoff"),
      // The generic last_message may belong to a different turn, not this switch.
      lastMessage: pending.lastMessage === null ? null : redactSensitiveText(pending.lastMessage, secrets, "model_handoff"),
      previousAgentId: pending.oldAgentId,
      switchedAt,
    };
  }

  private storedHandoff(run: StageRunRow): ModelRespawnHandoff | null {
    if (!run.handoff_json) return null;
    try {
      const value = JSON.parse(run.handoff_json) as Partial<ModelRespawnHandoff>;
      if (value?.kind !== "model_switch_respawn" || typeof value.toProvider !== "string") return null;
      return value as ModelRespawnHandoff;
    } catch {
      return null;
    }
  }

  private async continuePendingSwitch(run: StageRunRow, stage: TaskStageRow, task: TaskRow, pending: PendingSwitch, reuseChecked = false, countRetry = false): Promise<void> {
    if (pending.transport === "continue") return;
    if (this.stopped || this.launching.has(run.id) || !run.connection_id) return;
    const selected: ModelCandidate = {
      provider: pending.targetProvider,
      modeId: pending.targetModeId,
      thinkingOptionId: pending.targetThinkingOptionId,
    };
    if (!selected.provider || pending.targetCandidateIndex < 0) {
      this.failRun(run, "切换目标缺少模型。");
      return;
    }
    const expectedIndex = run.candidate_index;
    if (!this.runIsCurrent(run.id, "starting", expectedIndex)) return;
    this.launching.add(run.id);
    try {
      const nonce = randomBytes(16).toString("base64url");
      const now = this.stamp();
      let token = "";
      const hinted = run.paseo_agent_id || !pending.oldAgentId ? run : { ...run, paseo_agent_id: pending.oldAgentId };
      const placement = await this.resolveSharedWorkspace(task, stage, hinted);
      if (!placement || !this.runIsCurrent(run.id, "starting", expectedIndex)) return;
      if (placement.mode === "unverified") {
        this.holdForRecovery(this.store.getStageRun(run.id) ?? run, placement.error, placement.unreachable);
        return;
      }
      if (placement.mode === "fail") {
        this.failWorkspacePlacement(this.store.getStageRun(run.id) ?? run, placement);
        return;
      }
      const connectionId = placement.mode === "reuse" ? placement.connectionId : run.connection_id;
      const endpointGeneration = placement.mode === "reuse" ? placement.endpointGeneration : run.paseo_endpoint_generation ?? 0;
      if (!this.observations.ready(connectionId)) {
        this.holdForRecovery(this.store.getStageRun(run.id) ?? run, "连接尚未就绪，创建尚未发出。");
        return;
      }
      const cwd = run.cwd || this.store.getProject(task.project_id)?.default_cwd || "";
      // Empty newTokenId: the cross-provider switch has not chosen creation yet.
      // Recovery rechecks the previous stage agent before issuing a token.
      if (!reuseChecked && pending.newTokenId === "" && task.reuse_stage_agent === 1
        && (run.provider ?? "").split("/")[0] !== pending.targetProvider.split("/")[0]) {
        const current = this.store.getStageRun(run.id) ?? run;
        const handoff = this.storedHandoff(current) ?? this.handoffFromPendingSwitch(current, pending, now);
        const decision = await this.attemptFallbackReuse(
          current, task, stage, selected, pending.targetCandidateIndex, placement, connectionId, endpointGeneration,
          pending.oldAgentId || handoff.previousAgentId || "", handoff, metaOf(pending),
        );
        if (decision === "handled") return;
      }
      let frozenPrompt = "";
      const armed = this.store.transaction(() => {
        const current = this.store.getStageRun(run.id);
        if (!current || current.paseo_agent_id || !this.runIsCurrent(current.id, "starting", expectedIndex)) return false;
        if ((current.spawn_nonce ?? null) !== (run.spawn_nonce ?? null)) return false;
        const plan = parsePendingSwitch(current.pending_switch_json);
        if (!plan) return false;
        const retryCount = current.create_retry_count ?? 0;
        if (countRetry && retryCount >= MAX_CREATE_RETRIES) return false;
        if (countRetry) {
          this.store.revokeRunTokens(current.id, now);
          this.deferredTokens.delete(run.id);
          token = this.issueToken(current, stage, now);
        } else {
          token = this.deferredTokens.get(run.id) ?? "";
          if (!token) {
            this.store.revokeRunToken(plan.newTokenId, now);
            token = this.issueToken(current, stage, now);
          }
        }
        const tokenRow = this.store.findRunTokenByHash(hashToken(token));
        if (!tokenRow) return false;
        const recoveredHandoff = current.handoff_json ? null : this.handoffFromPendingSwitch(current, plan, now);
        frozenPrompt = this.store.getTaskStage(current.task_stage_id)?.prompt_template ?? stage.prompt_template;
        this.store.updateStageRun(current.id, {
          spawn_nonce: nonce,
          ...workspaceSpawnFields(current, placement, nonce, cwd, effectiveWorktreeEnabled(task, this.store.getProject(task.project_id))),
          ...(placement.mode === "reuse" && connectionId !== current.connection_id
            ? { connection_id: connectionId, paseo_workspace_id: placement.workspaceId, paseo_endpoint_generation: endpointGeneration, workspace_created_by_folio: 0 }
            : {}),
          pending_switch_json: JSON.stringify({
            nonce,
            targetCandidateIndex: plan.targetCandidateIndex,
            targetProvider: plan.targetProvider,
            targetModeId: plan.targetModeId,
            targetThinkingOptionId: plan.targetThinkingOptionId,
            newTokenId: tokenRow.id,
            newTokenHash: tokenRow.token_hash,
            reason: recoveredHandoff?.reason ?? plan.reason,
            lastMessage: recoveredHandoff?.lastMessage ?? plan.lastMessage,
            oldAgentId: connectionId === current.connection_id ? plan.oldAgentId : null,
            ...metaOf(plan),
          } satisfies PendingSwitch),
          ...(countRetry ? {
            create_retry_count: retryCount + 1,
            unreconciled_nonce: null,
            paseo_unreachable_at: null,
            paseo_unreachable_reason: null,
          } : {}),
          ...(recoveredHandoff ? { handoff_json: JSON.stringify(recoveredHandoff) } : {}),
          updated_at: now,
        });
        if (countRetry) {
          const taskNow = this.store.getTask(current.task_id);
          if (taskNow && taskNow.current_run_id === current.id) {
            this.store.updateTask(current.task_id, {
              workflow_state: "running",
              status: this.humanBlockHeld(taskNow) ? "blocked" : "in_progress",
              updated_at: now,
            });
          }
          this.activity(current.task_id, { kind: "system", name: "Folio" }, "spawn_retry",
            `远端确认未受理这次创建，已自动重试（${retryCount + 1}/${MAX_CREATE_RETRIES}）。`);
        }
        this.store.setPendingStagePrompt(current.id, stagePromptRecord(frozenPrompt));
        return true;
      });
      if (!armed || !token) return;
      const generation = this.observations.connectionGeneration(connectionId);
      const outcome = await this.observations.command(() => this.bridge.createAgent(
          connectionId,
          this.agentOptions(stage, { ...run, spawn_nonce: nonce }, token, selected, true, nonce, connectionId, placement, cwd, frozenPrompt),
          endpointGeneration,
      ));
      if (this.finishCreate(run, connectionId, nonce, generation, placement, token, outcome)) {
        if (pending.oldAgentId && run.connection_id) this.agentNotes.delete(`${run.connection_id}:${pending.oldAgentId}`);
        this.activity(task.id, { kind: "system", name: "Folio" }, "model_switched",
          `因配额或限流，从 ${run.provider ?? ""} 自动切到 ${selected.provider}（重建代理）。`);
      }
    } finally {
      this.launching.delete(run.id);
    }
  }

  private async spawnAgent(run: StageRunRow, suppliedToken: string, countRetry = false): Promise<void> {
    let token = suppliedToken;
    const fresh = this.observedRun(run.id);
    // The durable reservation survives the in-memory launch lock. Only recovery
    // may settle an outstanding dispatch; starting alone doesn't permit a new one.
    if (this.stopped || fresh?.status !== "starting" || this.launching.has(fresh.id)
      || fresh.paseo_agent_id || (!countRetry && fresh.spawn_nonce) || fresh.reuse_dispatch_json) return;
    const task = this.store.getTask(fresh.task_id);
    const stage = this.store.getTaskStage(fresh.task_stage_id);
    if (!task || !stage) return;
    const expectedStatus = "starting" as const;
    const expectedIndex = fresh.candidate_index;
    if (fresh.connection_id && !this.observations.ready(fresh.connection_id)) {
      this.deferredTokens.set(fresh.id, token);
      this.markUnreachable(fresh, "连接尚未就绪，创建尚未发出。");
      return;
    }
    this.launching.add(fresh.id);
    try {
    const candidates = this.candidates(stage);
    const selected = candidates[expectedIndex];
    if (!selected?.provider) {
      if (this.runIsCurrent(fresh.id, expectedStatus, expectedIndex)) {
        const project = this.store.getProject(task.project_id);
        const gaps: StageEnvGap[] = ["model"];
        if (project && !this.reusesExistingWorkspace(task, stage)) {
          for (const gap of this.stageEnvGaps(stage, project)) {
            if (gap !== "model") gaps.push(gap);
          }
        }
        this.failRun(fresh, stageEnvMissingText(gaps).zh);
      }
      return;
    }
    const placement = await this.resolveSharedWorkspace(task, stage, fresh);
    if (!placement) return;
    if (placement.mode === "unverified") {
      if (!this.runIsCurrent(fresh.id, expectedStatus, expectedIndex)) return;
      this.deferredTokens.set(fresh.id, token);
      this.holdForRecovery(this.store.getStageRun(fresh.id) ?? fresh, placement.error, placement.unreachable);
      return;
    }
    if (placement.mode === "fail") {
      if (this.runIsCurrent(fresh.id, expectedStatus, expectedIndex)) this.failWorkspacePlacement(this.store.getStageRun(fresh.id) ?? fresh, placement);
      return;
    }
    const connectionId = placement.mode === "reuse" ? placement.connectionId : fresh.connection_id;
    const cwd = fresh.cwd ?? "";
    // Paseo selects an existing workspace by ID; only launches by path require a cwd.
    if (!connectionId || (placement.mode !== "reuse" && !cwd)) {
      if (this.runIsCurrent(fresh.id, expectedStatus, expectedIndex)) {
        const gaps: StageEnvGap[] = [];
        if (!connectionId) gaps.push("connection");
        if (placement.mode !== "reuse" && !cwd) gaps.push("cwd");
        this.failRun(fresh, stageEnvMissingText(gaps).zh);
      }
      return;
    }
    const endpointGeneration = placement.mode === "reuse" ? placement.endpointGeneration : this.store.getConnection(connectionId)?.endpoint_generation;
    if (endpointGeneration === undefined) {
      if (this.runIsCurrent(fresh.id, expectedStatus, expectedIndex)) this.failRun(fresh, stageEnvMissingText(["connection"]).zh);
      return;
    }
    if (!this.observations.ready(connectionId)) {
      this.deferredTokens.set(fresh.id, token);
      this.markUnreachable(fresh, "连接尚未就绪，创建尚未发出。");
      return;
    }
    if (task.reuse_stage_agent === 1) {
      const reused = await this.tryStageAgentReuse(task, stage, fresh, selected, placement, connectionId, endpointGeneration, token);
      if (!reused) return;
      token = reused.token;
    }
    const nonce = randomBytes(16).toString("base64url");
    const armedAt = this.stamp();
    const frozenPrompt = this.store.transaction(() => {
      const current = this.store.getStageRun(fresh.id);
      if (!current || current.paseo_agent_id || !this.runIsCurrent(fresh.id, expectedStatus, expectedIndex)) return null;
      const retryCount = current.create_retry_count ?? 0;
      if (countRetry) {
        if (current.spawn_nonce !== fresh.spawn_nonce || retryCount >= MAX_CREATE_RETRIES) return null;
        this.store.revokeRunTokens(current.id, armedAt);
        this.deferredTokens.delete(fresh.id);
        token = this.issueToken(current, stage, armedAt);
      } else if (current.spawn_nonce) return null;
      const promptTemplate = this.store.getTaskStage(fresh.task_stage_id)?.prompt_template ?? stage.prompt_template;
      this.store.updateStageRun(fresh.id, {
        spawn_nonce: nonce,
        ...workspaceSpawnFields(current, placement, nonce, cwd, effectiveWorktreeEnabled(task, this.store.getProject(task.project_id))),
        connection_id: connectionId,
        paseo_endpoint_generation: endpointGeneration,
        ...(countRetry ? {
          create_retry_count: retryCount + 1,
          unreconciled_nonce: null,
          paseo_unreachable_at: null,
          paseo_unreachable_reason: null,
        } : {}),
        updated_at: armedAt,
      });
      if (countRetry) {
        const taskNow = this.store.getTask(fresh.task_id);
        if (taskNow && taskNow.current_run_id === fresh.id) {
          this.store.updateTask(fresh.task_id, {
            workflow_state: "running",
            status: this.humanBlockHeld(taskNow) ? "blocked" : "in_progress",
            updated_at: armedAt,
          });
        }
        this.activity(fresh.task_id, { kind: "system", name: "Folio" }, "spawn_retry",
          `远端确认未受理这次创建，已自动重试（${retryCount + 1}/${MAX_CREATE_RETRIES}）。`);
      }
      this.store.setPendingStagePrompt(fresh.id, stagePromptRecord(promptTemplate));
      return promptTemplate;
    });
    if (frozenPrompt === null) return;
    const generation = this.observations.connectionGeneration(connectionId);
    const outcome = await this.observations.command(() => this.bridge.createAgent(
        connectionId,
        this.agentOptions(stage, fresh, token, selected, false, nonce, connectionId, placement, cwd, frozenPrompt),
        endpointGeneration,
    ));
    if (!this.finishCreate(fresh, connectionId, nonce, generation, placement, token, outcome)
      && outcome.kind === "accepted" && !this.runIsCurrent(fresh.id, expectedStatus, expectedIndex)) {
      this.settleLaunchingExternalEvents(task.id, "started");
    }
    } finally {
      this.launching.delete(fresh.id);
    }
  }

  private async tryStageAgentReuse(
    task: TaskRow, stage: TaskStageRow, run: StageRunRow, selected: ModelCandidate,
    placement: WorkspacePlacement, connectionId: string, endpointGeneration: number, token: string,
    fallback?: { sourceAgentId: string },
  ): Promise<{ token: string } | null> {
    const history = this.store.latestStageAgent(run);
    const candidate = history?.candidate;
    const agentId = candidate?.paseo_agent_id;
    if (!candidate || !agentId || !history) return { token };
    // The session that just failed is not a reuse target, even if an earlier run bound it.
    if (fallback?.sourceAgentId && agentId === fallback.sourceAgentId) return { token };
    const system = { kind: "system", name: "Folio" } as const;
    const skip = (reason: string) => {
      this.activity(task.id, system, "stage_agent_reuse_skipped", `原阶段代理 ${agentId} 无法续用（${reason}），改为新建。`);
      return { token };
    };
    const connection = this.store.getConnection(connectionId);
    const family = selected.provider.split("/")[0];
    const workspaceId = placement.mode === "reuse" ? placement.workspaceId : candidate.paseo_workspace_id;
    if (!connection) return skip("宿主机或端点已变更");
    const staticReason = this.reuseStaticMismatch(task, stage, candidate, selected, placement, connectionId, endpointGeneration);
    if (staticReason) return skip(staticReason);

    const inject = connection.inject_folio_mcp === 1;
    const generation = this.observations.connectionGeneration(connectionId);
    const stillCurrent = () => !this.stopped && this.runIsCurrent(run.id, "starting", run.candidate_index);
    const sameDispatchSettings = () => {
      const latest = this.store.getConnection(connectionId);
      return latest?.endpoint_generation === endpointGeneration && latest.inject_folio_mcp === connection.inject_folio_mcp
        && this.observations.currentConnection(connectionId, generation);
    };
    const defer = (reason: string, unreachable = true) => {
      if (token) this.deferredTokens.set(run.id, token);
      this.holdForRecovery(this.store.getStageRun(run.id) ?? run, reason, unreachable);
      return null;
    };
    const incompatible = (agent: NormalizedAgent | null): string | null => {
      if (!agent) return "宿主机已确认代理不存在";
      if (agent.archivedAt !== null) return "代理已归档";
      if (agent.pendingPermissions.length) return "代理有待批权限";
      if (agent.status === "closed" && agent.resumable === false) return "原会话不可续用";
      if (agent.id !== agentId || (agent.labels?.["folio.task_id"] && agent.labels["folio.task_id"] !== task.id)
        || (agent.labels?.["folio.stage_id"] && !history.stageIds.includes(agent.labels["folio.stage_id"]))) return "代理归属不一致";
      if (workspaceId && agent.workspaceId !== workspaceId) return "原代理不在目标工作区";
      if (placement.mode === "local" && stage.cwd && agent.cwd !== stage.cwd) return "原代理目录不一致";
      if (agent.provider.split("/")[0] !== family) return "模型提供方不一致";
      if ((agent.labels?.["folio.mcp"] === "1") !== inject) return "Folio MCP 注入设置不一致";
      return null;
    };

    // Archive work can itself be waiting on a stage launch. Defer via recovery
    // rather than blocking this launch on it or reusing an Agent being archived.
    if (this.archive.hasPendingAgentArchive(candidate.id)) return defer("上次交付的 Agent 归档尚未结束，等候核实。", false);
    let answer = await this.observations.inspect(connectionId, agentId);
    if (!stillCurrent()) return null;
    if (!sameDispatchSettings()) return defer("查证期间宿主机连接或设置已变化。");
    if (!answer.ok) return defer(answer.reason, answer.unreachable);
    let agent = answer.value;
    if (agent?.status === "unknown") return defer("宿主机未确认原代理状态。", false);
    const reason = incompatible(agent);
    if (!agent || reason) return skip(reason ?? "代理不存在");

    let originalTokenId: string | null = null;
    if (inject) {
      // Older Folio runs did not record the credential identity. Only adopt an unambiguous original.
      const legacy = candidate.agent_token_id ? [] : this.store.listRunTokens(candidate.id);
      originalTokenId = candidate.agent_token_id ?? (legacy.length === 1 ? legacy[0]!.id : null);
      const original = originalTokenId ? this.store.getRunToken(originalTokenId) : null;
      const tokenRun = original && this.store.getStageRun(original.stage_run_id);
      if (!original || original.revoked_at === null || original.task_id !== task.id || !tokenRun
        || !history.stageIds.includes(tokenRun.task_stage_id)) return skip("没有可转绑的原阶段令牌");
    }
    if (candidate.task_stage_id !== stage.id) {
      const previousStage = this.store.getTaskStage(candidate.task_stage_id);
      const previous = previousStage && this.candidates(previousStage)[candidate.candidate_index];
      // An omitted setter leaves the remote config intact; use normal creation for a removed override.
      if ((!selected.modeId && previous?.modeId && agent.modeId)
        || (!selected.thinkingOptionId && previous?.thinkingOptionId && agent.thinkingOptionId)) {
        return skip("无法确认原代理已恢复模型默认设置");
      }
    } else if ((!selected.modeId && agent.modeId) || (!selected.thinkingOptionId && agent.thinkingOptionId)) {
      // In-place migration keeps the stage id, so the old candidate list is gone. A live explicit mode still cannot be cleared by omitting it.
      return skip("无法确认原代理已恢复模型默认设置");
    }
    const configMatches = (snapshot: NormalizedAgent) => {
      const provider = snapshot.provider.includes("/") || !snapshot.model ? snapshot.provider : `${snapshot.provider}/${snapshot.model}`;
      return provider === selected.provider && (!selected.modeId || snapshot.modeId === selected.modeId)
        && (!selected.thinkingOptionId || snapshot.thinkingOptionId === selected.thinkingOptionId);
    };
    if (!configMatches(agent)) {
      const switched = await this.observations.command(() => this.bridge.switchAgentModel(connectionId, agentId, {
        provider: selected.provider, modeId: selected.modeId ?? null, thinkingOptionId: selected.thinkingOptionId ?? null,
      }, endpointGeneration));
      if (!stillCurrent()) return null;
      if (!sameDispatchSettings()) return defer("切换模型期间宿主机连接或设置已变化。");
      if (switched.kind === "rejected") return skip(switched.reason);
      if (switched.kind !== "accepted") return defer(switched.reason);
      // Applying config can take time. Recheck archive and permission status immediately before send.
      answer = await this.observations.inspect(connectionId, agentId);
      if (!stillCurrent()) return null;
      if (!sameDispatchSettings()) return defer("查证期间宿主机连接或设置已变化。");
      if (!answer.ok) return defer(answer.reason, answer.unreachable);
      agent = answer.value;
      if (agent?.status === "unknown") return defer("宿主机未确认原代理状态。", false);
      const reason = incompatible(agent);
      if (!agent || reason) return skip(reason ?? "代理不存在");
      if (!configMatches(agent)) return skip("宿主机未应用本轮模型设置");
    }

    const taskRuns = this.store.listStageRuns(task.id);
    const usage = reuseUsageBaseline(taskRuns, { agentId, connectionId, endpointGeneration }, agent);
    const dispatch: ReuseDispatch = { agentId, title: agent.title, workspaceId: agent.workspaceId ?? workspaceId,
      cwd: agent.cwd || candidate.cwd || run.cwd || "",
      baseline: { turnId: agent.activeTurn?.turnId ?? null }, usageBaseline: usage.baseline, usageBaselineUpdatedAt: usage.updatedAt };
    const payload = JSON.stringify(dispatch);
    const nonce = randomBytes(16).toString("base64url");
    const now = this.stamp();
    let prompt = "";
    const prepared = this.store.transaction(() => {
      if (!stillCurrent() || !sameDispatchSettings()) return false;
      const currentPrompt = (this.store.getTaskStage(run.task_stage_id) ?? stage).prompt_template;
      const bound = this.store.latestStageAgent(this.store.getStageRun(run.id) ?? run);
      const lastConfirmed = this.store.latestConfirmedStagePrompt({
        taskId: task.id,
        stageIds: bound?.stageIds ?? history.stageIds,
        connectionId,
        endpointGeneration,
        agentId,
      });
      const decision = reuseStagePrompt(currentPrompt, lastConfirmed);
      prompt = reuseContinuation(stage.name, run.attempt, run.id, inject, decision.messagePrompt);
      const waitResume = waitResumeText(this.store, run.id);
      if (waitResume) prompt = `${prompt}\n\n${waitResume}`;
      // The old turn has the same bearer as its successor. Reserve its token ID,
      // but grant no access until the host acknowledgement or reconciliation.
      this.store.revokeRunTokens(run.id, now);
      const plan = fallback ? parsePendingSwitch(this.store.getStageRun(run.id)?.pending_switch_json ?? null) : null;
      this.store.updateStageRun(run.id, { connection_id: connectionId, paseo_endpoint_generation: endpointGeneration,
        spawn_nonce: nonce, reuse_dispatch_json: payload, agent_token_id: originalTokenId,
        ...(plan ? { pending_switch_json: JSON.stringify({ ...plan, nonce }) } : {}),
        updated_at: now });
      this.store.setPendingStagePrompt(run.id, decision.record);
      return true;
    });
    if (!prepared) return stillCurrent() ? defer("发送前宿主机连接或设置已变化。") : null;
    this.deferredTokens.delete(run.id);
    const outcome = await this.observations.command(() => this.bridge.send(connectionId, agentId, prompt, {
      messageId: reuseMessageId(run.id, nonce), activeTurnBehavior: "interrupt",
    }, endpointGeneration));
    const current = this.store.getStageRun(run.id);
    if (!current || !stillCurrent() || current.reuse_dispatch_json !== payload || current.spawn_nonce !== nonce) return null;
    const sameEndpointNow = this.runOnCurrentEndpoint(current);
    const online = sameEndpointNow && this.observations.currentConnection(connectionId, generation);
    if (outcome.kind === "accepted") {
      // A cross-generation receipt does not prove this switch reached the resumed session.
      if (fallback && !online) {
        this.holdForRecovery(current, "续跑回执跨连接代，等待查证。");
        return null;
      }
      this.confirmReuse(current, dispatch, online);
      return null;
    }
    if (outcome.kind === "unknown" || (outcome.kind === "rejected" && !online) || !sameEndpointNow) {
      this.holdForRecovery(current, outcome.reason);
      return null;
    }
    const unsent = outcome.kind === "not_sent";
    this.store.transaction(() => {
      const stamp = this.stamp();
      this.store.revokeRunTokens(run.id, stamp);
      if (!unsent && !fallback) token = this.issueToken(run, stage, stamp);
      this.store.updateStageRun(run.id, { spawn_nonce: null, reuse_dispatch_json: null, agent_token_id: null, updated_at: stamp });
      this.store.clearPendingStagePrompt(run.id);
    });
    if (unsent) {
      // No request left Folio. On recovery obtain a new pre-issued token and recheck the original Agent.
      this.holdForRecovery(current, outcome.reason);
      return null;
    }
    return skip(outcome.reason);
  }

  private reuseStaticMismatch(
    task: TaskRow, stage: TaskStageRow, candidate: StageRunRow, selected: ModelCandidate,
    placement: WorkspacePlacement, connectionId: string, endpointGeneration: number,
  ): string | null {
    const connection = this.store.getConnection(connectionId);
    const family = selected.provider.split("/")[0];
    const workspaceId = placement.mode === "reuse" ? placement.workspaceId : candidate.paseo_workspace_id;
    if (!connection || !sameEndpoint(candidate, connection) || connection.endpoint_generation !== endpointGeneration) return "宿主机或端点已变更";
    if (placement.mode === "branch-off" || (candidate.paseo_workspace_id && candidate.paseo_workspace_id !== workspaceId)
      || (placement.mode === "local" && stage.cwd && stage.cwd !== candidate.cwd)) return "工作区或目录已变更";
    if (candidate.provider?.split("/")[0] !== family) return "模型提供方已变更";
    if (this.store.listStageRuns(task.id).some((item) => item.paseo_agent_id === candidate.paseo_agent_id && item.connection_id === connectionId
      && OPEN_RUN_STATUS[item.status] && item.auto_reject_parked !== 1)) return "原代理仍绑定到未结束的运行";
    return null;
  }

  // Persist the switch before any host call so a restart resumes the reuse check instead of creating.
  private armFallbackReuse(
    run: StageRunRow, handoff: ModelRespawnHandoff, selected: ModelCandidate, targetIndex: number, sourceAgentId: string,
    placement: WorkspacePlacement, connectionId: string, endpointGeneration: number, meta: SwitchMeta,
  ): boolean {
    const now = this.stamp();
    return this.store.transaction(() => {
      const current = this.store.getStageRun(run.id);
      if (!current || current.status !== "running" || current.candidate_index !== run.candidate_index
        || current.paseo_agent_id !== run.paseo_agent_id || !this.runIsCurrent(current.id, "running", current.candidate_index)) return false;
      this.captureCachedUsage(current);
      this.store.revokeRunTokens(current.id, now);
      const sameConnection = connectionId === current.connection_id;
      this.store.updateStageRun(current.id, {
        status: "starting",
        paseo_agent_id: null,
        spawn_nonce: null,
        reuse_dispatch_json: null,
        ...(sameConnection ? {} : {
          connection_id: connectionId,
          paseo_workspace_id: placement.mode === "reuse" ? placement.workspaceId : current.paseo_workspace_id,
          paseo_endpoint_generation: endpointGeneration,
          workspace_created_by_folio: 0,
        }),
        pending_switch_json: JSON.stringify({
          nonce: "",
          targetCandidateIndex: targetIndex,
          targetProvider: selected.provider,
          targetModeId: selected.modeId ?? null,
          targetThinkingOptionId: selected.thinkingOptionId ?? null,
          newTokenId: "",
          newTokenHash: "",
          reason: handoff.reason,
          lastMessage: handoff.lastMessage,
          oldAgentId: sameConnection ? sourceAgentId : null,
          ...meta,
        } satisfies PendingSwitch),
        handoff_json: JSON.stringify(handoff),
        updated_at: now,
      });
      return true;
    });
  }

  private async attemptFallbackReuse(
    run: StageRunRow, task: TaskRow, stage: TaskStageRow, selected: ModelCandidate, targetIndex: number,
    placement: WorkspacePlacement, connectionId: string, endpointGeneration: number,
    sourceAgentId: string, handoff: ModelRespawnHandoff, meta: SwitchMeta,
  ): Promise<"handled" | "create"> {
    const history = this.store.latestStageAgent(run);
    const agentId = history?.candidate.paseo_agent_id;
    if (!history || !agentId || agentId === sourceAgentId) return "create";
    const current = this.store.getStageRun(run.id) ?? run;
    const pending = parsePendingSwitch(current.pending_switch_json);
    const armed = current.status === "starting" && pending?.newTokenId === "";
    if (!armed) {
      const reason = this.reuseStaticMismatch(task, stage, history.candidate, selected, placement, connectionId, endpointGeneration);
      if (reason) {
        this.activity(task.id, { kind: "system", name: "Folio" }, "stage_agent_reuse_skipped", `原阶段代理 ${agentId} 无法续用（${reason}），改为新建。`);
        return "create";
      }
      if (!this.armFallbackReuse(run, handoff, selected, targetIndex, sourceAgentId, placement, connectionId, endpointGeneration, meta)) return "handled";
    }
    const fresh = this.store.getStageRun(run.id) ?? run;
    const reused = await this.tryStageAgentReuse(
      task, stage, fresh, selected, placement, connectionId, endpointGeneration, "", { sourceAgentId },
    );
    return reused ? "create" : "handled";
  }

  private async reconcileReuse(run: StageRunRow, connectionId: string): Promise<void> {
    const dispatch = JSON.parse(run.reuse_dispatch_json!) as ReuseDispatch;
    const nonce = run.spawn_nonce;
    const endpointGeneration = run.paseo_endpoint_generation;
    if (!nonce || endpointGeneration == null) return;
    const generation = this.observations.connectionGeneration(connectionId);
    const currentRun = () => {
      const current = this.observedRun(run.id);
      return !this.stopped && current?.status === "starting" && current.spawn_nonce === nonce
        && this.runOnCurrentEndpoint(current) ? current : null;
    };
    this.launching.add(run.id);
    try {
      const answer = await this.observations.inspect(connectionId, dispatch.agentId);
      let current = currentRun();
      if (!current) return;
      if (!answer.ok) {
        this.holdForRecovery(current, answer.reason, answer.unreachable);
        return;
      }
      const agent = answer.value;
      const turnId = agent?.activeTurn?.turnId;
      if (agent?.id === dispatch.agentId && agent.status === "running" && agent.archivedAt === null && turnId && turnId !== dispatch.baseline.turnId) {
        // A new turn alone could be a human's unrelated prompt. Correlate the daemon's
        // admitted user message with this exact attempt before activating its bearer.
        const proof = await this.observations.matchPromptTurn(connectionId, dispatch.agentId, reuseMessageId(run.id, nonce),
          { kind: "active", turnId }, endpointGeneration);
        current = currentRun();
        if (!current) return;
        if (!proof.ok || !this.observations.currentConnection(connectionId, generation)) {
          this.holdForRecovery(current, proof.ok ? "查证期间连接已变化。" : proof.reason, proof.ok || proof.unreachable);
          return;
        }
        if (proof.value) {
          this.confirmReuse(current, dispatch, true, true);
          return;
        }
      }
      this.clearUnreachable(current, "原代理尚未确认收到本轮任务，未另建代理。");
      this.noteUnreconciledSpawn(current, "无法确认原代理是否收到本轮任务。请先在 Paseo 核实；若确认未启动，可打回重做。");
      this.observations.retry(current.id, this.directoryRetryMs);
    } finally {
      this.launching.delete(run.id);
    }
  }

  private confirmReuse(run: StageRunRow, dispatch: ReuseDispatch, online: boolean, admitted = false): void {
    const stage = this.store.getTaskStage(run.task_stage_id);
    const now = this.stamp();
    const confirmed = this.store.transaction(() => {
      const connection = run.connection_id ? this.store.getConnection(run.connection_id) : null;
      // Delivery identifies the Agent to bind, but a policy change in flight can
      // forbid reactivating its bearer. Keep the token ID as history, not access.
      if (run.agent_token_id && sameEndpoint(run, connection) && connection.inject_folio_mcp === 1
        && !this.store.rebindRevokedRunToken(run.agent_token_id, run, `${stage?.name ?? run.task_stage_id} #${run.attempt}`)) return false;
      if (online) this.clearUnreachable(run, "原代理已收到本轮任务。");
      else this.markUnreachable(run, "续跑回执跨连接代，等待查证。");
      const pending = parsePendingSwitch(run.pending_switch_json);
      const switching = Boolean(pending?.targetProvider);
      const history = parseHistory(run.fallback_history_json);
      if (switching && pending) {
        history.push(respawnHistory(run.provider ?? "", pending, pending.reason, now));
        rememberModelSwitchEvent(this.store, {
          outcome: "switched",
          taskId: run.task_id,
          stageName: stage?.name ?? "",
          fromProvider: run.provider ?? "",
          toProvider: pending.targetProvider,
          source: pending.source,
          mode: "respawn",
          ruleId: pending.ruleId,
          ruleName: pending.ruleName,
          reasonCode: "switched",
          errorExcerpt: pending.reason,
        }, now, this.bridge.knownSecrets());
      }
      const usageHistory = updateUsageHistory({ ...run, paseo_agent_id: dispatch.agentId }, null,
        { baseline: dispatch.usageBaseline ?? null, updatedAt: dispatch.usageBaselineUpdatedAt });
      this.store.updateStageRun(run.id, { paseo_agent_id: dispatch.agentId, paseo_agent_title: dispatch.title,
        paseo_workspace_id: dispatch.workspaceId, cwd: dispatch.cwd, workspace_created_by_folio: 0,
        reuse_dispatch_json: null, reuse_baseline_json: admitted ? null : JSON.stringify(dispatch.baseline), unreconciled_nonce: null,
        ...(usageHistory ? { usage_json: usageHistory } : {}),
        ...(switching && pending ? {
          provider: pending.targetProvider,
          candidate_index: pending.targetCandidateIndex,
          fallback_history_json: JSON.stringify(history),
          pending_switch_json: null,
        } : {}),
        // Fallback reuse continues the same run, so the failed candidate's clock stays.
        ...(online ? { status: "running" as const, ...(switching ? {} : { started_at: now }) } : {}), updated_at: now });
      if (run.connection_id) {
        this.store.confirmPendingStagePrompt(run.id, now, {
          connectionId: run.connection_id,
          endpointGeneration: run.paseo_endpoint_generation ?? 0,
          agentId: dispatch.agentId,
        });
      }
      this.activity(run.task_id, { kind: "system", name: "Folio" }, "stage_agent_reused", `沿用原阶段代理 ${dispatch.agentId} 继续「${stage?.name ?? run.task_stage_id}」（第 ${run.attempt} 次）。`);
      if (switching && pending) {
        this.activity(run.task_id, { kind: "system", name: "Folio" }, "model_switched",
          `因配额或限流，从 ${run.provider ?? ""} 自动切到 ${pending.targetProvider}（沿用原阶段代理）。`);
      }
      return true;
    });
    if (!confirmed) {
      this.noteUnreconciledSpawn(run, "宿主已确认续跑，但无法转绑原阶段令牌。请在 Paseo 核实本轮运行。");
      return;
    }
    this.agentNotes.delete(`${run.connection_id}:${dispatch.agentId}`);
    this.baselines.delete(run.id);
    this.advanceTurnGeneration(run.id);
    this.observations.clearRetry(run.id);
    this.settleLaunchingEvents();
    if (this.runOnCurrentEndpoint(run)) this.followCreated(run.id);
  }

  private handleCreateFailure(run: StageRunRow, outcome: { kind: "rejected" | "not_sent" | "unknown"; reason: string }, token: string, placement: WorkspacePlacement): void {
    if (outcome.kind === "rejected") {
      this.store.clearPendingStagePrompt(run.id);
      // The pinned SDK also turns negative create replies into plain Errors.
      // An arbitrary create rejection does not establish that the workspace is gone.
      if ((placement.mode === "reuse" || placement.mode === "branch-off")
        && workspaceLost(outcome.reason)) {
        if (placement.mode === "reuse" && placement.plain && !run.paseo_agent_id) {
          this.schedulePlainFallback(run, placement.workspaceId, outcome.reason);
          return;
        }
        this.failSession(run, "invalid_workspace", outcome.reason);
        return;
      }
      const workspaceRestoreSuggested = placement.mode === "reuse" && !placement.plain
        && this.store.getTask(run.task_id)?.archive_workspace_on_workflow_complete === 1;
      this.failRun(run, outcome.reason, workspaceRestoreSuggested);
      return;
    }
    if (outcome.kind === "not_sent") {
      this.store.updateStageRun(run.id, { spawn_nonce: null, updated_at: this.stamp() });
      this.store.clearPendingStagePrompt(run.id);
      this.deferredTokens.set(run.id, token);
    } else {
      this.deferredTokens.delete(run.id);
    }
    this.holdForRecovery(run, outcome.reason);
  }

  private holdForRecovery(run: StageRunRow, reason: string, unreachable = true): void {
    if (unreachable) this.markUnreachable(run, reason);
    this.observations.retry(run.id, this.directoryRetryMs);
  }

  private followCreated(runId: string): void {
    const run = this.observedRun(runId);
    if (run?.paseo_unreachable_at) {
      const target = this.observationTarget(run);
      if (target) void this.requestLiveCheck(target);
    } else {
      this.follow(runId);
    }
  }

  private follow(runId: string): void {
    if (this.stopped) return;
    const run = this.store.getStageRun(runId);
    if (!run?.paseo_agent_id || !run.connection_id || run.status !== "running" || !this.runOnCurrentEndpoint(run)
      || !this.observations.ready(run.connection_id)) return;
    this.followTurn(runId, run.connection_id, run.paseo_agent_id, run.candidate_index, this.turnGenerationOf(runId));
  }

  private followTurn(
    runId: string,
    connectionId: string,
    agentId: string,
    expectedCandidateIndex: number,
    expectedGeneration: number,
  ): void {
    const serial = (this.watches.get(runId)?.serial ?? 0) + 1;
    const turnId = this.agentNotes.get(`${connectionId}:${agentId}`)?.turnId ?? null;
    this.watches.set(runId, { serial, turnId, boundAtStart: turnId != null });
    this.tracked.add(runId);
    this.observations.wait({ runId, connectionId, agentId, candidateIndex: expectedCandidateIndex, turnGeneration: expectedGeneration }, serial, this.waitTimeoutMs);
  }

  private onAgents(connectionId: string, generation: number, agents: NormalizedAgent[], first: boolean): void {
    this.claimDirectoryStarts(connectionId, agents);
    const connection = this.store.getConnection(connectionId);
    const byId = new Map(agents.map((agent) => [agent.id, agent]));
    for (const candidate of this.store.listStageRunsByStatus(["starting", "running", "awaiting_delivery", "waiting_human"])) {
      if (candidate.connection_id !== connectionId || !candidate.paseo_agent_id) continue;
      const run = this.observedRun(candidate.id);
      if (!run || !this.runOnCurrentEndpoint(run)) continue;
      const target = this.observationTarget(run);
      if (!target) continue;
      const agent = byId.get(target.agentId);
      const needsCheck = !agent ? "missing" : agent.archivedAt ? `archived:${agent.archivedAt}`
        : agent.status === "closed" ? (agent.resumable === false ? "not_resumable" : "closed") : null;
      const key = needsCheck ? `${generation}:${needsCheck}` : null;
      const abandoned = Boolean(run.paseo_unreachable_at)
        && !this.observations.verifying(run.id) && !this.observations.retryPending(run.id);
      if (key && (this.directoryTerminal.get(run.id) !== key || abandoned)) {
        this.directoryTerminal.set(run.id, key);
        void this.requestLiveCheck(target, !first);
      } else if (!key && this.directoryTerminal.delete(run.id) && this.observations.verifying(run.id)) {
        void this.requestLiveCheck(target, true);
      }
    }
    for (const agent of agents) {
      const run = this.store.currentRunForAgent(connectionId, agent.id);
      if (!run || !sameEndpoint(run, connection)) continue;
      if (agent.lastUsage && this.observedRun(run.id)) this.captureUsage(run, agent.lastUsage, agent.updatedAt, agent.usageScopeKey ?? null);
      if (agent.archivedAt || agent.status === "closed") continue;
      const target = this.observationTarget(run);
      if (!target) continue;
      if (this.needsCommentTurnProof(run, agent)) {
        const fingerprint = `${agent.status}\0${agent.updatedAt}\0${agent.activeTurn?.turnId ?? ""}\0${agent.pendingPermissions.map((permission) => permission.id).join(",")}`;
        const changed = this.noteAgent(connectionId, agent, run.candidate_index);
        const unresolved = this.unresolvedCommentProofs.get(run.id) === fingerprint;
        if (changed || (unresolved && !this.observations.verifying(run.id))) {
          this.unresolvedCommentProofs.set(run.id, fingerprint);
          this.observations.clearRetry(run.id);
          void this.requestLiveCheck(target, changed);
        }
        continue;
      }
      if (this.observations.verifying(run.id)) {
        const previous = this.agentNotes.get(`${connectionId}:${agent.id}`);
        const turn = agent.activeTurn?.turnId ?? null;
        if (!first && turn && turn !== previous?.turnId && this.noteAgent(connectionId, agent, run.candidate_index)) {
          void this.requestLiveCheck(target, true);
        }
        continue;
      }
      if (run.paseo_unreachable_at) {
        // Directory rows can only ask for a live check. They must not clear the outage themselves.
        if (!this.observations.retryPending(run.id)) void this.requestLiveCheck(target);
        continue;
      }
      const ticket = this.observations.ticket(target);
      this.backfillWorkspace(run, agent, connection.endpoint_generation);
      if (run.auto_reject_parked === 1) continue;
      if (!this.noteAgent(connectionId, agent, run.candidate_index)) continue;
      if (run.reuse_baseline_json && (agent.status === "error" || agent.status === "idle" || agent.pendingPermissions.length > 0)) {
        void this.requestLiveCheck(target);
        continue;
      }
      const note = this.agentNotes.get(`${connectionId}:${agent.id}`);
      this.observeLiveTurn(run, agent);
      const task = this.store.getTask(run.task_id);
      if (this.trackParkedAgent(run, agent, ticket, note)) continue;
      if (agent.pendingPermissions.length > 0) {
        if (run.status !== "running" && run.status !== "waiting_human") continue;
        const title = agent.pendingPermissions[0]?.title ?? "需要人在 Paseo 里处理权限。";
        void this.onTerminal(ticket, { status: "permission", error: title, lastMessage: null }, null, true, note);
        continue;
      }
      if (task?.workflow_state === "blocked" && run.status === "running" && agent.status !== "error") {
        this.resumeRun(run);
        continue;
      }
      if (agent.status === "error") {
        if (this.faultMatches(agent.lastError, run.provider) && !this.quotaFailureIsCurrent(run, agent)) continue;
        void this.onTerminal(
          ticket,
          { status: "error", error: agent.lastError, lastMessage: null, turnId: agent.activeTurn?.turnId ?? null },
          null,
          true,
          note,
        );
      }
    }
  }

  private needsCommentTurnProof(run: StageRunRow, agent: NormalizedAgent): boolean {
    return (run.status === "awaiting_delivery" || run.status === "waiting_human")
      && !agent.archivedAt && agent.status !== "closed"
      && (agent.status !== "idle" || agent.pendingPermissions.length > 0) && this.store.hasCommentTurnDispatch(run);
  }

  private trackParkedAgent(run: StageRunRow, agent: NormalizedAgent, ticket: ObservationTicket, note: AgentNote | undefined): boolean {
    if (run.kind !== "agent") return false;
    if (run.status !== "awaiting_delivery" && run.status !== "waiting_human") return false;
    if (agent.pendingPermissions.length > 0) {
      this.resumeRun(run);
      const title = agent.pendingPermissions[0]?.title ?? "需要人在 Paseo 里处理权限。";
      void this.onTerminal(ticket, { status: "permission", error: title, lastMessage: null }, null, true, note);
      return true;
    }
    if (agent.status === "running") {
      this.resumeRun(run);
      return true;
    }
    if (agent.status === "error") {
      if (this.faultMatches(agent.lastError, run.provider) && !this.quotaFailureIsCurrent(run, agent)) return true;
      void this.onTerminal(
        ticket,
        { status: "error", error: agent.lastError, lastMessage: null, turnId: agent.activeTurn?.turnId ?? null },
        null,
        true,
        note,
      );
      return true;
    }
    return true;
  }

  private async onTerminal(
    ticket: ObservationTicket,
    result: RunResult,
    watchSerial: number | null = null,
    confirmedSnapshot = false,
    note?: AgentNote,
  ): Promise<void> {
    const { runId, candidateIndex, turnGeneration } = ticket;
    await this.exclusive(runId, async () => {
      if (this.stopped) return;
      if (watchSerial != null && this.watches.get(runId)?.serial !== watchSerial) return;
      const run = this.observedRun(runId);
      if (!run || !this.ownsObservation(run, ticket)) return;
      if (note && this.agentNotes.get(`${ticket.connectionId}:${ticket.agentId}`) !== note) return;
      if (run.status !== "running" && !(confirmedSnapshot && result.status === "error")) return;
      if (this.receiptRejected(run, result, watchSerial)) {
        this.rewatchLiveTurn(run, watchSerial);
        return;
      }
      const safeLast = result.lastMessage ? redactSensitiveText(result.lastMessage, this.bridge.knownSecrets()) : null;
      if (result.status !== "error" && safeLast) {
        this.store.updateStageRun(run.id, { last_message: safeLast, updated_at: this.stamp() });
      }
      if (result.status === "idle") {
        const pending = observedPermissions(this.store, run);
        if (pending.length > 0) {
          this.parkPermission(run, pending[0] || "需要人在 Paseo 里处理权限。");
          return;
        }
        this.parkIdle(run);
        return;
      }
      if (result.status === "permission") {
        this.parkPermission(run, result.error ?? "需要人在 Paseo 里处理权限。");
        return;
      }
      if (result.status === "timeout") {
        this.activity(run.task_id, { kind: "system", name: "Folio" }, "stage_timeout", "等待回合超时，阶段仍在运行。");
        return;
      }
      if (result.status === "error") {
        const stage = this.store.getTaskStage(run.task_stage_id);
        const candidates = stage ? this.candidates(stage) : [];
        const config = readModelSwitchConfig(this.store);
        const maySwitch = candidateIndex + 1 < candidates.length || config.mappings.some((item) => item.enabled) || config.globalFallbackChain.length > 0;
        const needsSnapshot = !confirmedSnapshot && (result.turnId || maySwitch);
        const observedError = needsSnapshot ? await this.mergedRunError(run, result.error) : result.error;
        if (!this.runStillOpen(run.id, run.status, candidateIndex, turnGeneration) || !this.ownsObservation(run, ticket)) return;
        if (this.receiptRejected(run, result, watchSerial)) {
          this.rewatchLiveTurn(run, watchSerial);
          return;
        }
        const errorText = needsSnapshot && observedError !== null
          ? redactSensitiveText(observedError, this.bridge.knownSecrets()) : observedError;
        const current = currentModel(run, candidates);
        const decision = decideModelSwitch({
          config,
          errorText,
          current,
          stageCandidates: candidates,
          candidateIndex: run.candidate_index,
          history: parseHistory(run.fallback_history_json),
          cooledProviders: listModelSwitchCooldowns(this.store, this.stamp()).map((row) => row.provider),
        });
        const switching = decision.action === "switch";
        const storedLast = switching && result.lastMessage
          ? redactSensitiveText(result.lastMessage, this.bridge.knownSecrets(), "model_handoff") : safeLast;
        if (storedLast) this.store.updateStageRun(run.id, { last_message: storedLast, updated_at: this.stamp() });
        if (decision.action !== "ignore" && result.turnId && !this.claimQuotaSwitch(run, result.turnId, errorText ?? "")) return;
        if (decision.action !== "ignore" && config.cooldownSeconds > 0 && current.provider) {
          const failedAt = this.stamp();
          const expiresAt = new Date(Date.parse(failedAt) + config.cooldownSeconds * 1000).toISOString();
          rememberModelSwitchCooldown(this.store, {
            provider: current.provider,
            failedAt,
            expiresAt,
            ruleId: decision.match.ruleId,
            reason: errorText ?? "",
          }, this.bridge.knownSecrets());
        }
        if (decision.action === "switch") {
          this.consumeAgentError(run, errorText ?? "");
          this.rememberBaseline(run, errorText ?? "");
          if (run.status !== "running") this.resumeRun(run, false, true);
          await this.switchModel(run, ticket, errorText ?? decision.match.excerpt, safeLast, {
            reason: observedError ?? errorText ?? decision.match.excerpt, lastMessage: result.lastMessage || null,
          }, result.turnId ?? null, decision);
          return;
        }
        if (decision.action === "skip") {
          this.consumeAgentError(run, errorText ?? "");
          this.rememberBaseline(run, errorText ?? "");
          this.parkSwitchSkip(run, decision, errorText ?? "");
          return;
        }
        this.parkExecutionError(run, errorText ?? run.error ?? "运行失败。");
      }
    });
  }

  private stageAgentWasReused(run: StageRunRow): boolean {
    const agentId = run.paseo_agent_id;
    if (!agentId) return false;
    return this.store.listActivity(run.task_id).some((row) => row.kind === "stage_agent_reused" && row.body.includes(agentId));
  }

  private async switchModel(
    run: StageRunRow, ticket: ObservationTicket, reason: string, lastMessage: string | null,
    interruption: Pick<ModelRespawnHandoff, "reason" | "lastMessage">, failedTurnId: string | null,
    plan: Extract<ModelSwitchDecision, { action: "switch" }>,
  ): Promise<void> {
    const secrets = this.bridge.knownSecrets();
    reason = redactSensitiveText(reason, secrets);
    lastMessage = lastMessage ? redactSensitiveText(lastMessage, secrets) : null;
    const stage = this.store.getTaskStage(run.task_stage_id);
    const task = this.store.getTask(run.task_id);
    if (!stage || !task || !run.connection_id || !run.paseo_agent_id) {
      this.failRun(run, reason);
      return;
    }
    const sourceConnectionId = run.connection_id;
    const sourceAgentId = run.paseo_agent_id;
    const list = this.candidates(stage);
    const next = plan.target;
    const nextIndex = plan.nextCandidateIndex;
    const current = currentModel(run, list);
    const currentProvider = current.provider;
    const meta = switchMeta(current, next, plan);
    if (!next.provider) {
      this.failRun(run, reason);
      return;
    }
    let mode: ModelSwitchMode = plan.mode;
    const allowRespawn = readModelSwitchConfig(this.store).sameProviderMode !== "in_place_only";
    const expectedIndex = run.candidate_index;
    const expectedGeneration = this.turnGenerationOf(run.id);
    const still = (status: StageRunRow["status"]): boolean => (
      this.runStillOpen(run.id, status, expectedIndex, expectedGeneration)
    );
    const stillOnEndpoint = (): boolean => {
      if (!still("running")) return false;
      if (this.runOnCurrentEndpoint(run)) return this.ownsObservation(run, ticket);
      this.markUnreachable(this.store.getStageRun(run.id) ?? run, RETARGETED_RUN);
      return false;
    };
    if (!stillOnEndpoint()) return;
    if (mode === "continue") {
      const legacy = await this.switchAcrossProviders(
        run, sourceConnectionId, sourceAgentId, next, nextIndex, currentProvider, meta, reason, lastMessage, stillOnEndpoint,
      );
      if (!legacy) return;
      mode = "respawn";
    }
    let continuationMessageId: string | null = null;
    // A cleared reuse fence is not "never reused". Only that run keeps a continuation
    // baseline; a normal in-place switch must not grow one or the next 429 waits forever.
    const reuseFence = Boolean(run.reuse_baseline_json) || this.stageAgentWasReused(run);
    if (mode === "in_place") {
      let outcome = await this.observations.command(() => this.bridge.switchAgentModel(sourceConnectionId, sourceAgentId, {
          provider: next.provider,
          modeId: next.modeId ?? null,
          thinkingOptionId: next.thinkingOptionId ?? null,
      }));
      if (!stillOnEndpoint()) return;
      if (outcome.kind === "accepted") {
        // Same session is not reconfigured. folio.mcp=1 is written only when that session was created with MCP.
        const sessionHasMcp = this.bridge.cachedAgent(run.connection_id, run.paseo_agent_id)?.labels?.["folio.mcp"] === "1";
        continuationMessageId = newId("msg");
        const messageId = continuationMessageId;
        outcome = await this.observations.command(() => this.bridge.send(
          sourceConnectionId,
          sourceAgentId,
          continuationText(reason, lastMessage, this.injectsFolioMcp(sourceConnectionId) && sessionHasMcp),
          {
            messageId,
            activeTurnBehavior: "interrupt",
          },
        ));
        // The admitted continuation may publish a new active turn before its
        // ACK and supersede the failure's observation ticket. That does not
        // invalidate the send. This cannot depend on the old reuse fence: a
        // proven dispatch clears it before the switch is recorded.
        if (reuseFence && outcome.kind === "accepted") {
          if (!still("running") || !this.runOnCurrentEndpoint(run)
            || !this.observations.currentConnection(sourceConnectionId, ticket.generation)) return;
        } else if (!stillOnEndpoint()) return;
      }
      if (outcome.kind === "rejected") {
        if (!allowRespawn) {
          this.parkSwitchFailure(run, plan, reason);
          return;
        }
        mode = "respawn";
      } else if (outcome.kind !== "accepted") {
        this.holdForRecovery(this.store.getStageRun(run.id) ?? run, outcome.reason);
        return;
      }
    }
    const now = this.stamp();
    if (mode === "respawn") {
      const placement = await this.resolveSharedWorkspace(task, stage, run);
      if (!placement || !stillOnEndpoint()) return;
      if (placement.mode === "unverified") {
        this.holdForRecovery(this.store.getStageRun(run.id) ?? run, placement.error, placement.unreachable);
        return;
      }
      if (placement.mode === "fail") {
        this.failWorkspacePlacement(run, placement);
        return;
      }
      const connectionId = placement.mode === "reuse" ? placement.connectionId : run.connection_id;
      const endpointGeneration = placement.mode === "reuse" ? placement.endpointGeneration : run.paseo_endpoint_generation ?? 0;
      if (!this.observations.ready(connectionId)) {
        this.holdForRecovery(this.store.getStageRun(run.id) ?? run, "连接尚未就绪，创建尚未发出。");
        return;
      }
      const oldAgentId = run.paseo_agent_id;
      const cwd = run.cwd || this.store.getProject(task.project_id)?.default_cwd || "";
      const handoff: ModelRespawnHandoff = {
        kind: "model_switch_respawn",
        fromProvider: currentProvider,
        toProvider: next.provider,
        fromCandidateIndex: expectedIndex,
        toCandidateIndex: nextIndex,
        reason: redactSensitiveText(interruption.reason, secrets, "model_handoff"),
        lastMessage: interruption.lastMessage === null ? null : redactSensitiveText(interruption.lastMessage, secrets, "model_handoff"),
        previousAgentId: oldAgentId,
        switchedAt: now,
      };
      const crossProvider = currentProvider.split("/")[0] !== next.provider.split("/")[0];
      if (task.reuse_stage_agent === 1 && crossProvider) {
        this.launching.add(run.id);
        const decision = await this.attemptFallbackReuse(
          run, task, stage, next, nextIndex, placement, connectionId, endpointGeneration, oldAgentId, handoff, meta,
        ).finally(() => {
          this.launching.delete(run.id);
        });
        if (decision === "handled") return;
        const fresh = this.store.getStageRun(run.id) ?? run;
        const pendingReuse = parsePendingSwitch(fresh.pending_switch_json);
        if (fresh.status === "starting" && pendingReuse?.newTokenId === "") {
          await this.continuePendingSwitch(fresh, stage, task, pendingReuse, true);
          return;
        }
      }
      const nonce = randomBytes(16).toString("base64url");
      let token = "";
      let frozenPrompt = "";
      const armed = this.store.transaction(() => {
        if (!still("running")) return false;
        this.captureCachedUsage(run);
        this.store.revokeRunTokens(run.id, now);
        token = this.issueToken(run, stage, now);
        const tokenRow = this.store.findRunTokenByHash(hashToken(token));
        if (!tokenRow) return false;
        frozenPrompt = this.store.getTaskStage(run.task_stage_id)?.prompt_template ?? stage.prompt_template;
        this.store.updateStageRun(run.id, {
          status: "starting",
          paseo_agent_id: null,
          // The old workspace stays. The detail link hides while this run is starting
          // without an agent, and a failed replacement still has a worktree to reuse.
          spawn_nonce: nonce,
          ...workspaceSpawnFields(this.store.getStageRun(run.id) ?? run, placement, nonce, cwd, effectiveWorktreeEnabled(task, this.store.getProject(task.project_id))),
          ...(placement.mode === "reuse" && connectionId !== run.connection_id
            ? { connection_id: connectionId, paseo_workspace_id: placement.workspaceId, paseo_endpoint_generation: endpointGeneration, workspace_created_by_folio: 0 }
            : {}),
          pending_switch_json: JSON.stringify({
            nonce,
            targetCandidateIndex: nextIndex,
            targetProvider: next.provider,
            targetModeId: next.modeId ?? null,
            targetThinkingOptionId: next.thinkingOptionId ?? null,
            newTokenId: tokenRow.id,
            newTokenHash: tokenRow.token_hash,
            reason: handoff.reason,
            lastMessage: handoff.lastMessage,
            oldAgentId: connectionId === run.connection_id ? oldAgentId : null,
            ...meta,
          } satisfies PendingSwitch),
          handoff_json: JSON.stringify(handoff),
          updated_at: now,
        });
        this.store.setPendingStagePrompt(run.id, stagePromptRecord(frozenPrompt));
        return true;
      });
      if (!armed || !token) return;
      this.launching.add(run.id);
      try {
        const generation = this.observations.connectionGeneration(connectionId);
        const outcome = await this.observations.command(() => this.bridge.createAgent(
          connectionId,
          this.agentOptions(stage, run, token, next, true, nonce, connectionId, placement, cwd, frozenPrompt),
          endpointGeneration,
        ));
        if (this.finishCreate(run, connectionId, nonce, generation, placement, token, outcome)) {
          this.agentNotes.delete(`${run.connection_id}:${oldAgentId}`);
          this.activity(task.id, { kind: "system", name: "Folio" }, "model_switched",
            `因配额或限流，从 ${currentProvider} 自动切到 ${next.provider}（重建代理）。`);
        }
      } finally {
        this.launching.delete(run.id);
      }
      return;
    }
    if (!still("running")) return;
    const history = parseHistory(run.fallback_history_json);
    history.push(faultHistory(current, next, reason, now, mode, meta));
    const applied = this.store.transaction(() => {
      if (!still("running") || !this.runOnCurrentEndpoint(run)) return false;
      this.store.updateStageRun(run.id, {
        status: "running",
        provider: next.provider,
        candidate_index: nextIndex,
        fallback_history_json: JSON.stringify(history),
        pending_switch_json: null,
        reuse_baseline_json: reuseFence && continuationMessageId
          ? JSON.stringify({ turnId: failedTurnId, messageId: continuationMessageId } satisfies ReuseBaseline)
          : run.reuse_baseline_json,
        updated_at: now,
      });
      return true;
    });
    if (!applied) return;
    this.missingStartProbes.delete(run.id);
    this.activity(
      task.id,
      { kind: "system", name: "Folio" },
      "model_switched",
      `因配额或限流，从 ${currentProvider} 自动切到 ${next.provider}（原地切换）。`,
    );
    this.noteSwitched(run, stage.name, currentProvider, next.provider, meta, mode, reason);
    this.advanceTurnGeneration(run.id);
    this.deferredTokens.delete(run.id);
    this.followCreated(run.id);
  }

  private parkSwitchSkip(run: StageRunRow, decision: Extract<ModelSwitchDecision, { action: "skip" }>, error: string): void {
    const sentence = skipSentence(decision.reason, decision.match.ruleName);
    const safe = redactSensitiveText(error, this.bridge.knownSecrets());
    this.parkExecutionError(run, safe ? `${sentence}\n${safe}` : sentence);
    this.activity(run.task_id, { kind: "system", name: "Folio" }, "model_switch_skipped", sentence);
    rememberModelSwitchEvent(this.store, {
      outcome: "skipped",
      taskId: run.task_id,
      stageName: this.store.getTaskStage(run.task_stage_id)?.name ?? "",
      fromProvider: run.provider ?? "",
      toProvider: null,
      source: null,
      mode: null,
      ruleId: decision.match.ruleId,
      ruleName: decision.match.ruleName,
      reasonCode: decision.reason,
      errorExcerpt: safe,
    }, this.stamp(), this.bridge.knownSecrets());
  }

  private async switchAcrossProviders(
    run: StageRunRow, connectionId: string, agentId: string, next: ModelCandidate, nextIndex: number,
    fromProvider: string, meta: SwitchMeta, reason: string, lastMessage: string | null, stillOnEndpoint: () => boolean,
  ): Promise<boolean> {
    const handoffSecrets = this.bridge.knownSecrets();
    reason = redactSensitiveText(reason, handoffSecrets, "model_handoff");
    lastMessage = lastMessage == null ? null : redactSensitiveText(lastMessage, handoffSecrets, "model_handoff");
    const existing = parsePendingSwitch(this.store.getStageRun(run.id)?.pending_switch_json ?? run.pending_switch_json);
    if (existing?.transport === "continue") {
      return this.resumeProviderContinue(run, existing, connectionId, agentId, next, nextIndex, fromProvider, meta, reason, lastMessage, stillOnEndpoint);
    }
    if (!stillOnEndpoint()) return false;
    if (this.bridge.providerSwitching(connectionId) === false) return true;
    const pending = this.continueIntent(run, next, nextIndex, agentId, meta, reason, lastMessage, newId("msg"));
    if (!pending) return false;
    if (this.bridge.providerSwitching(connectionId) === null) {
      this.holdForRecovery(this.store.getStageRun(run.id) ?? run, "尚未确认当前 Paseo 是否支持原对话切换。");
      return false;
    }
    return this.dispatchProviderContinue(run, pending, connectionId, agentId, next, nextIndex, fromProvider, meta, reason, lastMessage, stillOnEndpoint);
  }

  private continueIntent(
    run: StageRunRow, next: ModelCandidate, nextIndex: number, agentId: string, meta: SwitchMeta,
    reason: string, lastMessage: string | null, messageId: string,
  ): PendingSwitch | null {
    const pending: PendingSwitch = {
      nonce: messageId, targetCandidateIndex: nextIndex, targetProvider: next.provider,
      targetModeId: next.modeId ?? null, targetThinkingOptionId: next.thinkingOptionId ?? null,
      newTokenId: "", newTokenHash: "", reason, lastMessage, oldAgentId: agentId,
      transport: "continue", phase: "intent", messageId, resumed: false, ...meta,
    };
    const wrote = this.store.transaction(() => {
      const current = this.store.getStageRun(run.id);
      const task = current ? this.store.getTask(current.task_id) : null;
      if (!current || !task || task.current_run_id !== current.id || current.status !== "running") return false;
      if (current.paseo_agent_id !== agentId || current.candidate_index !== run.candidate_index) return false;
      this.store.updateStageRun(current.id, { pending_switch_json: JSON.stringify(pending), updated_at: this.stamp() });
      return true;
    });
    return wrote ? pending : null;
  }

  private async resumeProviderContinue(
    run: StageRunRow, pending: PendingSwitch, connectionId: string, agentId: string, next: ModelCandidate,
    nextIndex: number, fromProvider: string, meta: SwitchMeta, reason: string, lastMessage: string | null,
    stillOnEndpoint: () => boolean,
  ): Promise<boolean> {
    if (pending.phase === "intent") {
      const capability = this.bridge.providerSwitching(connectionId);
      if (capability === false) {
        this.clearContinuePending(run.id);
        return true;
      }
      if (capability === null) {
        this.holdForRecovery(this.store.getStageRun(run.id) ?? run, "尚未确认当前 Paseo 是否支持原对话切换。");
        return false;
      }
      return this.dispatchProviderContinue(run, pending, connectionId, agentId, next, nextIndex, fromProvider, meta, reason, lastMessage, stillOnEndpoint);
    }
    const answer = await this.observations.inspect(connectionId, agentId);
    if (!answer.ok || !answer.value) {
      this.parkContinue(this.store.getStageRun(run.id) ?? run, pending, "原对话切换结果待核实，未另建代理。", "provider_switch_unverified", answer.ok ? "" : answer.reason);
      return false;
    }
    await this.settleObservedProviderContinue(run, answer.value, pending);
    return false;
  }

  private async dispatchProviderContinue(
    run: StageRunRow, pending: PendingSwitch, connectionId: string, agentId: string, next: ModelCandidate,
    nextIndex: number, fromProvider: string, meta: SwitchMeta, reason: string, lastMessage: string | null,
    stillOnEndpoint: () => boolean,
  ): Promise<boolean> {
    if (!stillOnEndpoint()) return false;
    const fresh = this.store.getStageRun(run.id) ?? run;
    const armed: PendingSwitch = { ...pending, phase: "armed", resumed: false };
    if (!this.store.transaction(() => {
      const current = this.store.getStageRun(run.id);
      if (!current || current.status !== "running" || current.paseo_agent_id !== agentId) return false;
      this.store.updateStageRun(current.id, { pending_switch_json: JSON.stringify(armed), updated_at: this.stamp() });
      return true;
    })) return false;
    const cached = this.bridge.cachedAgent(connectionId, agentId);
    const sealed = openUsageRange(fresh, cached?.usageScopeKey ?? null);
    if (sealed) this.store.updateStageRun(fresh.id, { usage_json: sealed, updated_at: fresh.updated_at });
    const text = continuationText(reason, lastMessage, this.injectsFolioMcp(connectionId) && cached?.labels?.["folio.mcp"] === "1");
    const endpoint = fresh.paseo_endpoint_generation ?? 0;
    const generation = this.observations.connectionGeneration(connectionId);
    const outcome = await this.observations.command(() => this.bridge.switchAgentProvider(connectionId, agentId, {
      provider: next.provider, modeId: next.modeId ?? null, thinkingOptionId: next.thinkingOptionId ?? null,
      text, messageId: pending.messageId ?? pending.nonce,
    }, endpoint));
    const current = this.store.getStageRun(run.id) ?? run;
    const pendingNow = parsePendingSwitch(current.pending_switch_json);
    const sameIntent = pendingNow?.transport === "continue"
      && (pendingNow.messageId ?? pendingNow.nonce) === (armed.messageId ?? armed.nonce)
      && pendingNow.phase === "armed";
    if (current.status !== "running" || current.paseo_agent_id !== agentId || !sameIntent) return false;
    if (outcome.kind === "not_sent") {
      if (outcome.reason.includes("不支持在原对话")) {
        this.clearContinuePending(run.id);
        return true;
      }
      const intent: PendingSwitch = { ...armed, phase: "intent", attempts: (armed.attempts ?? 0) + 1 };
      this.store.updateStageRun(current.id, { pending_switch_json: JSON.stringify(intent), updated_at: this.stamp() });
      if ((intent.attempts ?? 0) >= 2) {
        this.holdForRecovery(current, outcome.reason);
        return false;
      }
      // The call never left. A dead endpoint cannot be retried; a dropped connection
      // retries once reconcile sees this generation again. Do not leave phase armed,
      // or the next check treats the unsent switch as an unverified delivery.
      if (!this.runOnCurrentEndpoint(current)) {
        this.markUnreachable(current, RETARGETED_RUN);
        return false;
      }
      if (this.observations.currentConnection(connectionId, generation) && this.observations.ready(connectionId)) {
        return this.dispatchProviderContinue(run, intent, connectionId, agentId, next, nextIndex, fromProvider, meta, reason, lastMessage, stillOnEndpoint);
      }
      this.holdForRecovery(current, outcome.reason);
      return false;
    }
    // A late success, rejection, or unknown receipt must not confirm the switch,
    // clear the intent, or send the continuation again.
    if (!this.runOnCurrentEndpoint(current)) {
      this.markUnreachable(current, RETARGETED_RUN);
      return false;
    }
    if (!this.observations.currentConnection(connectionId, generation)) {
      this.holdForRecovery(current, "原对话切换回执跨连接代，等待查证。");
      return false;
    }
    if (outcome.kind !== "accepted") {
      this.holdForRecovery(current, outcome.reason, outcome.kind !== "rejected");
      return false;
    }
    await this.applyProviderSwitchReply(current, armed, outcome.value, connectionId, agentId, nextIndex, fromProvider, meta, reason, text);
    return false;
  }

  private async applyProviderSwitchReply(
    run: StageRunRow, pending: PendingSwitch, reply: ProviderSwitchCall, connectionId: string, agentId: string,
    nextIndex: number, fromProvider: string, meta: SwitchMeta, reason: string, text: string,
  ): Promise<void> {
    const switched = reply.agent ? agentOnTarget(reply.agent, pending.targetProvider) : false;
    if (!reply.accepted && !switched) {
      const refusal = /busy|忙碌/i.test(reply.reason) ? "busy" : /permission|权限/i.test(reply.reason) ? "permission" : "rejected";
      const sentence = refusal === "busy"
        ? `命中规则「${pending.ruleName ?? ""}」，原对话切换时代理正忙，未另建代理。`
        : refusal === "permission"
          ? `命中规则「${pending.ruleName ?? ""}」，原对话切换需要人处理权限，未另建代理。`
          : `命中规则「${pending.ruleName ?? ""}」，原对话切换被拒绝，未另建代理。`;
      this.parkContinue(run, pending, sentence, refusal === "busy" ? "provider_switch_busy" : refusal === "permission" ? "provider_switch_permission" : "provider_switch_rejected", reply.reason);
      if (refusal === "permission") this.parkPermission(run, reply.reason);
      return;
    }
    if (!this.recordProviderContinue(run, pending, nextIndex, fromProvider, meta, reason)) return;
    const agent = reply.agent;
    if (reply.accepted && reply.agent?.lastUsage) this.captureUsage(run, reply.agent.lastUsage, reply.agent.updatedAt, reply.agent.usageScopeKey ?? null);
    await this.finishProviderContinueTurn(this.store.getStageRun(run.id) ?? run, { ...pending, phase: "landed" }, agent, connectionId, agentId, text, reply.accepted ? reply.deliveryStatus : null);
  }

  private recordProviderContinue(run: StageRunRow, pending: PendingSwitch, nextIndex: number, fromProvider: string, meta: SwitchMeta, reason: string): boolean {
    const now = this.stamp();
    const applied = this.store.transaction(() => {
      const current = this.store.getStageRun(run.id);
      const task = current ? this.store.getTask(current.task_id) : null;
      if (!current || !task || task.current_run_id !== current.id) return false;
      if (current.status !== "running" && current.status !== "awaiting_delivery") return false;
      const history = parseHistory(current.fallback_history_json);
      const recorded = history.at(-1)?.mode === "continue" && history.at(-1)?.toProvider === pending.targetProvider;
      if (!recorded) {
        history.push(faultHistory(
          { provider: fromProvider, modeId: meta.fromModeId, thinkingOptionId: meta.fromThinkingOptionId },
          { provider: pending.targetProvider, modeId: pending.toModeId, thinkingOptionId: pending.toThinkingOptionId },
          reason, now, "continue", meta,
        ));
      }
      this.store.updateStageRun(current.id, {
        status: current.status === "awaiting_delivery" ? current.status : "running",
        provider: pending.targetProvider,
        candidate_index: nextIndex,
        fallback_history_json: JSON.stringify(history),
        pending_switch_json: JSON.stringify({ ...pending, phase: "landed" } satisfies PendingSwitch),
        updated_at: now,
      });
      return !recorded;
    });
    if (!applied && !this.store.getStageRun(run.id)?.provider) return false;
    if (applied) {
      const stageName = this.store.getTaskStage(run.task_stage_id)?.name ?? "";
      this.activity(run.task_id, { kind: "system", name: "Folio" }, "model_switched", `因配额或限流，从 ${fromProvider} 自动切到 ${pending.targetProvider}（原对话续跑）。`);
      this.noteSwitched(run, stageName, fromProvider, pending.targetProvider, meta, "continue", reason);
      this.advanceTurnGeneration(run.id);
      this.missingStartProbes.delete(run.id);
      this.deferredTokens.delete(run.id);
    }
    const saved = this.store.getStageRun(run.id);
    return saved?.provider === pending.targetProvider;
  }

  private async finishProviderContinueTurn(
    run: StageRunRow, pending: PendingSwitch, agent: NormalizedAgent | null, connectionId: string, agentId: string,
    text: string, deliveryStatus: "queued" | null,
  ): Promise<void> {
    if (agent?.pendingPermissions.length) {
      this.parkPermission(run, agent.pendingPermissions[0]?.title ?? "需要人在 Paseo 里处理权限。");
      return;
    }
    const messageId = pending.messageId ?? pending.nonce;
    const liveTurn = Boolean(agent && (agent.status === "running" || agent.activeTurn));
    if (deliveryStatus === "queued") {
      this.clearUnreachable(run, "原对话切换已在当前代理上继续。");
      this.clearContinuePending(run.id);
      this.followCreated(run.id);
      return;
    }
    if (pending.resumed || !agent || !agentOnTarget(agent, pending.targetProvider)) {
      this.parkContinue(run, pending, "原对话切换结果待核实，未另建代理。", "provider_switch_unverified", "");
      return;
    }
    const proof = await this.observations.openingPrompt(connectionId, agent, run.paseo_endpoint_generation ?? 0);
    const fresh = this.store.getStageRun(run.id) ?? run;
    if (fresh.status !== "running" || fresh.paseo_agent_id !== agentId || !this.runOnCurrentEndpoint(fresh)) return;
    if (!proof.ok) {
      this.parkContinue(fresh, pending, "原对话切换结果待核实，未另建代理。", "provider_switch_unverified", proof.reason);
      return;
    }
    if (proof.value == null) {
      // No active turn, a timeline gap, or a changed snapshot is not proof the continuation never started.
      this.parkContinue(fresh, pending, "原对话切换结果待核实，未另建代理。", "provider_switch_unverified", "");
      return;
    }
    if (proof.value.messageId === messageId) {
      this.clearUnreachable(fresh, "原对话切换已在当前代理上继续。");
      this.clearContinuePending(fresh.id);
      this.followCreated(fresh.id);
      return;
    }
    if (liveTurn) {
      this.parkContinue(fresh, pending, "原对话切换结果待核实，未另建代理。", "provider_switch_unverified", "");
      return;
    }
    const resumed: PendingSwitch = { ...pending, phase: "landed", resumed: true };
    this.store.updateStageRun(fresh.id, { pending_switch_json: JSON.stringify(resumed), updated_at: this.stamp() });
    const send = await this.observations.command(() => this.bridge.send(connectionId, agentId, text, {
      messageId, activeTurnBehavior: "interrupt",
    }, fresh.paseo_endpoint_generation ?? 0));
    if (send.kind === "accepted") {
      this.clearContinuePending(fresh.id);
      this.followCreated(fresh.id);
      return;
    }
    this.parkContinue(fresh, resumed, "原对话已切换，首轮尚未启动，未另建代理。", "provider_switch_unverified", send.reason);
  }

  private async settleObservedProviderContinue(run: StageRunRow, agent: NormalizedAgent, pending: PendingSwitch): Promise<void> {
    if (pending.phase === "landed" || agentOnTarget(agent, pending.targetProvider)) {
      this.recordProviderContinue(run, pending, pending.targetCandidateIndex, run.provider ?? "", metaOf(pending), pending.reason);
      const cached = this.bridge.cachedAgent(run.connection_id ?? "", run.paseo_agent_id ?? "");
      const text = continuationText(pending.reason, pending.lastMessage, this.injectsFolioMcp(run.connection_id ?? "") && cached?.labels?.["folio.mcp"] === "1");
      await this.finishProviderContinueTurn(this.store.getStageRun(run.id) ?? run, { ...pending, phase: "landed", resumed: pending.resumed === true }, agent, run.connection_id ?? "", run.paseo_agent_id ?? "", text, null);
      return;
    }
    this.parkContinue(run, pending, "原对话切换结果待核实，未另建代理。", "provider_switch_unverified", agent.lastError ?? "");
  }

  private clearContinuePending(runId: string): void {
    const current = this.store.getStageRun(runId);
    if (!current?.pending_switch_json) return;
    if (parsePendingSwitch(current.pending_switch_json)?.transport !== "continue") return;
    this.store.updateStageRun(runId, { pending_switch_json: null, updated_at: this.stamp() });
  }

  private parkContinue(run: StageRunRow, pending: PendingSwitch, sentence: string, reasonCode: string, error: string): void {
    const safe = redactSensitiveText(error, this.bridge.knownSecrets());
    this.parkExecutionError(run, safe ? `${sentence}\n${safe}` : sentence);
    this.activity(run.task_id, { kind: "system", name: "Folio" }, "model_switch_failed", sentence);
    rememberModelSwitchEvent(this.store, {
      outcome: "failed", taskId: run.task_id, stageName: this.store.getTaskStage(run.task_stage_id)?.name ?? "",
      fromProvider: run.provider ?? "", toProvider: pending.targetProvider, source: pending.source, mode: "continue",
      ruleId: pending.ruleId, ruleName: pending.ruleName, reasonCode, errorExcerpt: safe,
    }, this.stamp(), this.bridge.knownSecrets());
  }

  private parkSwitchFailure(run: StageRunRow, plan: Extract<ModelSwitchDecision, { action: "switch" }>, error: string): void {
    const sentence = `命中规则「${plan.match.ruleName}」，同提供方原地切换被拒绝且不允许重建，阶段停靠。`;
    const safe = redactSensitiveText(error, this.bridge.knownSecrets());
    this.parkExecutionError(run, safe ? `${sentence}\n${safe}` : sentence);
    this.activity(run.task_id, { kind: "system", name: "Folio" }, "model_switch_failed", sentence);
    rememberModelSwitchEvent(this.store, {
      outcome: "failed",
      taskId: run.task_id,
      stageName: this.store.getTaskStage(run.task_stage_id)?.name ?? "",
      fromProvider: run.provider ?? "",
      toProvider: plan.target.provider,
      source: plan.source,
      mode: "in_place",
      ruleId: plan.match.ruleId,
      ruleName: plan.match.ruleName,
      reasonCode: "in_place_rejected",
      errorExcerpt: safe,
    }, this.stamp(), this.bridge.knownSecrets());
  }

  private noteSwitched(run: StageRunRow, stageName: string, fromProvider: string, toProvider: string, meta: SwitchMeta, mode: ModelSwitchMode, reason: string): void {
    rememberModelSwitchEvent(this.store, {
      outcome: "switched",
      taskId: run.task_id,
      stageName,
      fromProvider,
      toProvider,
      source: meta.source,
      mode,
      ruleId: meta.ruleId,
      ruleName: meta.ruleName,
      reasonCode: "switched",
      errorExcerpt: reason,
    }, this.stamp(), this.bridge.knownSecrets());
  }

  private parkIdle(run: StageRunRow, collected = false): void {
    const alreadyParked = run.status === "awaiting_delivery" && !run.paseo_unreachable_at;
    if (alreadyParked && (!collected || run.paseo_runtime_collected)) return;
    const now = this.stamp();
    const task = this.store.getTask(run.task_id);
    this.tracked.delete(run.id);
    this.store.transaction(() => {
      this.store.updateStageRun(run.id, { status: "awaiting_delivery", error: run.status === "awaiting_delivery" ? run.error : null,
        ...(collected ? { paseo_runtime_collected: 1 } : {}), updated_at: now });
      this.store.updateTask(run.task_id, { workflow_state: "awaiting_delivery", ...(task && !this.humanBlockHeld(task) ? { status: "in_progress" as const } : {}), updated_at: now });
      if (collected && !run.paseo_runtime_collected) {
        this.activity(run.task_id, { kind: "system", name: "Folio" }, "paseo_runtime_collected", "远端代理进程已闲置回收，原会话保留。可在 Paseo 继续对话，或在 Folio 里通过或打回。");
      } else if (!collected) {
        this.activity(run.task_id, { kind: "system", name: "Folio" }, "awaiting_delivery", "代理已停下，但没有调用交付。可以在 Paseo 里继续对话，或在 Folio 里通过或打回。");
      }
    });
    if (task && !alreadyParked) void this.drainWaitingSlots(task.project_id);
  }

  private parkExecutionError(run: StageRunRow, error: string): void {
    const safe = redactSensitiveText(error, this.bridge.knownSecrets());
    if (run.status === "awaiting_delivery" && run.error === safe) return;
    const now = this.stamp();
    const task = this.store.getTask(run.task_id);
    if (!task || task.current_run_id !== run.id) return;
    this.tracked.delete(run.id);
    this.store.transaction(() => {
      this.store.updateStageRun(run.id, { status: "awaiting_delivery", error: safe, updated_at: now });
      this.store.updateTask(task.id, { workflow_state: "awaiting_delivery", ...(this.humanBlockHeld(task) ? {} : { status: "in_progress" as const }), updated_at: now });
      this.activity(task.id, { kind: "system", name: "Folio" }, "execution_error", safe);
    });
    void this.drainWaitingSlots(task.project_id);
  }

  private observeLiveTurn(run: StageRunRow, agent: NormalizedAgent): void {
    if (run.status !== "running") return;
    const watch = this.watches.get(run.id);
    if (!watch) return;
    const turnId = agent.activeTurn?.turnId ?? null;
    const live = agent.status === "running" || agent.pendingPermissions.length > 0;
    if (!live || !turnId) return;
    if (watch.turnId === null) {
      watch.turnId = turnId;
      return;
    }
    if (watch.turnId === turnId) return;
    this.follow(run.id);
  }

  private receiptRejected(run: StageRunRow, result: RunResult, watchSerial: number | null): boolean {
    if (watchSerial != null && this.watches.get(run.id)?.serial !== watchSerial) return true;
    const note = run.connection_id && run.paseo_agent_id
      ? this.agentNotes.get(`${run.connection_id}:${run.paseo_agent_id}`)
      : undefined;
    const liveTurn = note && (note.status === "running" || note.permissions > 0) && note.turnId ? note.turnId : null;
    if (result.status === "idle") {
      if ((note?.permissions ?? 0) > 0 || (result.finalActivity?.permissions ?? 0) > 0) return true;
      const finalRunning = result.finalActivity?.status === "running" || result.finalActivity?.status === "initializing";
      if (finalRunning) return true;
      if (result.turnId && liveTurn && result.turnId !== liveTurn) return true;
      const watch = this.watches.get(run.id);
      if (!result.turnId && liveTurn && watch && (!watch.boundAtStart || watch.turnId !== liveTurn)) return true;
      return false;
    }
    // finishFromWait drops turnId when the beside-snapshot is still live and leaves that fact on
    // finalActivity. A wait receipt (watchSerial set) must not treat that as this turn's permission
    // or failure. Directory observations pass watchSerial null and keep their own turnId check.
    if (watchSerial != null && this.staleWaitReceipt(run, result, liveTurn)) return true;
    return result.turnId != null && liveTurn != null && result.turnId !== liveTurn;
  }

  private staleWaitReceipt(run: StageRunRow, result: RunResult, liveTurn: string | null): boolean {
    if (result.status === "error" && result.finalActivity) return true;
    if (result.status !== "permission") return false;
    const watch = this.watches.get(run.id);
    if (!result.turnId && liveTurn && watch && (!watch.boundAtStart || watch.turnId !== liveTurn)) return true;
    const finalTurn = result.finalActivity?.turnId ?? null;
    return Boolean(finalTurn && liveTurn && finalTurn !== liveTurn);
  }

  private rewatchLiveTurn(run: StageRunRow, completingSerial: number | null): void {
    const fresh = this.store.getStageRun(run.id) ?? run;
    if (fresh.auto_reject_parked === 1 || fresh.status !== "running") return;
    const watch = this.watches.get(fresh.id);
    if (completingSerial != null && watch && watch.serial !== completingSerial) return;
    if (completingSerial == null && watch?.boundAtStart && this.tracked.has(fresh.id)) return;
    this.follow(fresh.id);
  }

  private parkPermission(run: StageRunRow, message: string): void {
    const safe = redactSensitiveText(message, this.bridge.knownSecrets());
    const now = this.stamp();
    this.store.transaction(() => {
      const task = this.store.getTask(run.task_id);
      // 记在改 workflow_state 之前。之后 resumeRun 只能靠这条记录分辨人工受阻和纯权限阻塞。
      if (
        task
        && task.status === "blocked"
        && task.workflow_state !== "blocked"
        && task.workflow_state !== "failed"
      ) {
        this.store.noteHumanBlock(run.task_id, now);
      }
      this.store.updateTask(run.task_id, { status: "blocked", workflow_state: "blocked", updated_at: now });
      this.activity(run.task_id, { kind: "system", name: "Folio" }, "permission", safe);
    });
  }

  private humanBlockHeld(task: TaskRow): boolean {
    if (task.status !== "blocked") return false;
    // failed 本身只是运行失败。只有写成 failed 之前记下的人工受阻才会延续到打回重做或 start。
    if (task.workflow_state !== "blocked" && task.workflow_state !== "failed") return true;
    return this.store.humanBlockMarked(task.id);
  }

  private acceptedSpawn(connectionId: string, agentId: string, nonce: string): boolean {
    const agent = this.bridge.cachedAgent(connectionId, agentId);
    const label = agent?.labels?.["folio.spawn_nonce"];
    if (typeof label !== "string" || label.length === 0) return true;
    return label === nonce;
  }

  private failSession(run: StageRunRow, reason: PaseoSessionFailure, error = SESSION_FAILURE[reason]): void {
    this.clearUnreachable(run, "查证确认原运行不可继续。");
    this.failRun(run, error, reason === "invalid_workspace", reason);
  }

  private failWorkspacePlacement(run: StageRunRow, placement: Extract<WorkspacePlacement, { mode: "fail" }>): void {
    if (placement.workspaceInvalid) this.failSession(run, "invalid_workspace", placement.error);
    else this.failRun(run, placement.error);
  }

  private failRun(run: StageRunRow, error: string, workspaceRestoreSuggested = false, sessionFailure?: PaseoSessionFailure): void {
    const safe = redactSensitiveText(error, this.bridge.knownSecrets());
    const now = this.stamp();
    const current = this.store.getStageRun(run.id);
    if (!current || current.auto_reject_parked === 1 || TERMINAL_RUN_STATUS[current.status] === true) return;
    const task = this.store.getTask(current.task_id);
    // 看板上的人工受阻只改 status。写成 failed 之前要记下，避免打回重做或 start 覆盖后直接结单。
    if (
      task
      && task.status === "blocked"
      && task.workflow_state !== "blocked"
      && task.workflow_state !== "failed"
    ) {
      this.store.noteHumanBlock(current.task_id, now, "看板上的受阻在运行失败后保留，直到人把状态改离受阻。");
    }
    this.captureCachedUsage(current);
    this.store.updateStageRun(current.id, { status: "error", error: safe, workspace_restore_suggested: workspaceRestoreSuggested ? 1 : 0,
      paseo_session_failure: sessionFailure ?? null, reuse_baseline_json: null, finished_at: now, updated_at: now });
    this.advanceTurnGeneration(current.id);
    this.store.revokeRunTokens(current.id, now);
    this.store.updateTask(current.task_id, { workflow_state: "failed", status: "blocked", updated_at: now });
    this.forgetRun(current.id);
    this.activity(current.task_id, { kind: "system", name: "Folio" }, "stage_failed", safe);
    this.settleLaunchingEvents();
    if (task) void this.drainWaitingSlots(task.project_id);
  }

  private runOnCurrentEndpoint(run: StageRunRow): boolean {
    return sameEndpoint(run, run.connection_id ? this.store.getConnection(run.connection_id) : null);
  }

  private async resolveSharedWorkspace(task: TaskRow, stage: TaskStageRow, run: StageRunRow): Promise<WorkspacePlacement | null> {
    const project = this.store.getProject(task.project_id);
    if (effectiveWorktreeEnabled(task, project)) {
      const isolated = await this.resolveIsolatedWorkspace(task, stage, run, project);
      if (isolated) return isolated;
    }
    return this.resolvePlainWorkspace(task, run, project);
  }

  private async resolveIsolatedWorkspace(task: TaskRow, stage: TaskStageRow, run: StageRunRow, project: ProjectRow | null): Promise<WorkspacePlacement | null> {
    const stages = this.store.listTaskStages(task.id);
    const roles = this.isolationRolesFor(task, project);
    const role = roles.get(stage.position);
    if (!role) return null;
    const owner = stages.find((item) => item.position === role.ownerPosition);
    if (!owner) return { mode: "local" };
    const source = this.workspaceSourceRun(task.id, owner, run);
    if (!source) {
      if (role.role === "owner") return { mode: "branch-off" };
      return { mode: "fail", workspaceInvalid: true, error: `找不到前序 worktree：同项目阶段『${owner.name}』还没有建过代理` };
    }
    const connectionId = source.connection_id;
    if (!connectionId) return { mode: "fail", error: stageEnvMissingText(["connection"]).zh };
    const connection = this.store.getConnection(connectionId);
    const retargeted = { mode: "fail", workspaceInvalid: true, error: `连接端点已变更，无法复用阶段『${owner.name}』的 worktree。` } as const;
    if (!sameEndpoint(source, connection)) return retargeted;
    const endpointGeneration = connection.endpoint_generation;
    if (source.paseo_workspace_id) return { mode: "reuse", workspaceId: source.paseo_workspace_id, connectionId, endpointGeneration };

    const agentId = source.paseo_agent_id;
    const answer = agentId ? await this.observations.inspect(connectionId, agentId) : null;
    if (!sameEndpoint(source, this.store.getConnection(connectionId))) return retargeted;
    if (answer && !answer.ok) return { mode: "unverified", error: answer.reason, unreachable: answer.unreachable };
    const inspected = answer?.value ?? null;
    return this.store.transaction<WorkspacePlacement | null>(() => {
      // The requester, not the historical source run, authorizes this backfill.
      if (!this.runIsCurrent(run.id, run.status, run.candidate_index)) return null;
      const latest = this.store.getConnection(connectionId);
      if (!sameEndpoint(source, latest)) return retargeted;
      const workspaceId = inspected?.workspaceId?.trim();
      if (!workspaceId) return { mode: "fail", workspaceInvalid: true, error: `找不到前序 worktree：阶段『${owner.name}』的代理 ${agentId ?? ""} 没有 workspace` };
      const current = this.store.getStageRun(source.id);
      if (!current || !sameEndpoint(current, latest)
        || (current.paseo_agent_id ?? parsePendingSwitch(current.pending_switch_json)?.oldAgentId) !== agentId) {
        return { mode: "fail", workspaceInvalid: true, error: `阶段『${owner.name}』的 worktree 来源已变更。` };
      }
      const boundId = current.paseo_workspace_id || workspaceId;
      if (!current.paseo_workspace_id) {
        this.store.updateStageRun(source.id, { ...spawnWorkspaceBinding(current, boundId), paseo_endpoint_generation: endpointGeneration, updated_at: this.stamp() });
      }
      return { mode: "reuse", workspaceId: boundId, connectionId, endpointGeneration };
    });
  }

  // A normal directory is not an isolation group. Reuse only a workspace this task's own
  // Folio dispatch already bound on the same connection, endpoint, and directory.
  private resolvePlainWorkspace(task: TaskRow, run: StageRunRow, project: ProjectRow | null): WorkspacePlacement {
    const connectionId = run.connection_id;
    const cwd = run.cwd ?? "";
    if (!connectionId) return { mode: "local" };
    const connection = this.store.getConnection(connectionId);
    if (!connection) return { mode: "local" };
    const wanted = isolationGroupKey(connectionId, cwd);
    const blocked = this.unavailablePlainWorkspaceIds(task.id);
    const roles = effectiveWorktreeEnabled(task, project) ? this.isolationRolesFor(task, project) : new Map();
    const stageAt = new Map(this.store.listTaskStages(task.id).map((item) => [item.id, item]));
    const candidates = this.store.listStageRuns(task.id).filter((item) => {
      const workspaceId = item.paseo_workspace_id?.trim() ?? "";
      // A switch can clear the agent id and spawn nonce while the bound workspace id remains.
      if (item.kind !== "agent" || item.external_session === 1 || !workspaceId) return false;
      if (!sameEndpoint(item, connection) || isolationGroupKey(item.connection_id, item.cwd) !== wanted) return false;
      const sourceStage = stageAt.get(item.task_stage_id);
      if (sourceStage && roles.has(sourceStage.position)) return false;
      if (blocked.has(workspaceId)) return false;
      return !this.store.workspaceUsedByOtherTask(task.id, connectionId, connection.endpoint_generation, workspaceId);
    });
    candidates.sort((left, right) => {
      if (left.started_at !== right.started_at) return left.started_at < right.started_at ? 1 : -1;
      return left.id < right.id ? 1 : -1;
    });
    const workspaceId = candidates[0]?.paseo_workspace_id?.trim();
    if (!workspaceId) return { mode: "local" };
    return { mode: "reuse", plain: true, workspaceId, connectionId, endpointGeneration: connection.endpoint_generation };
  }

  private isolationRolesFor(task: TaskRow, project: ProjectRow | null) {
    return isolationRoles(this.store.listTaskStages(task.id).map((item) => ({
      position: item.position,
      kind: item.kind,
      isolateWorkspace: item.isolate_workspace === 1,
      groupKey: isolationGroupKey(item.connection_id ?? project?.default_connection_id ?? null, item.cwd || project?.default_cwd || null),
    })));
  }

  private unavailablePlainWorkspaceIds(taskId: string): Set<string> {
    const ids = new Set<string>();
    const prefix = `${taskId}\0`;
    for (const key of this.unavailablePlainWorkspaces) {
      if (key.startsWith(prefix)) ids.add(key.slice(prefix.length));
    }
    for (const row of this.store.listActivity(taskId)) {
      if (row.kind !== "plain_workspace_unavailable") continue;
      const match = /^普通工作区「([^」]*)」已确认不存在或已归档/.exec(row.body);
      if (match?.[1]) ids.add(match[1]);
    }
    return ids;
  }

  private notePlainWorkspaceUnavailable(taskId: string, workspaceId: string): void {
    this.unavailablePlainWorkspaces.add(`${taskId}\0${workspaceId}`);
    const body = `普通工作区「${workspaceId}」已确认不存在或已归档，没有创建代理，改为在原目录继续。`;
    if (this.store.listActivity(taskId).some((row) => row.kind === "plain_workspace_unavailable" && row.body === body)) return;
    this.activity(taskId, { kind: "system", name: "Folio" }, "plain_workspace_unavailable", body);
  }

  private schedulePlainFallback(run: StageRunRow, workspaceId: string, reason: string): void {
    const fresh = this.store.getStageRun(run.id) ?? run;
    if (fresh.paseo_agent_id || fresh.status !== "starting" || !this.runIsCurrent(fresh.id, "starting", fresh.candidate_index)) return;
    if (this.unavailablePlainWorkspaces.has(`${fresh.task_id}\0${workspaceId}`)) {
      this.failRun(fresh, reason);
      return;
    }
    const stage = this.store.getTaskStage(fresh.task_stage_id);
    const task = this.store.getTask(fresh.task_id);
    if (!stage || !task) {
      this.failRun(fresh, reason);
      return;
    }
    this.notePlainWorkspaceUnavailable(fresh.task_id, workspaceId);
    const now = this.stamp();
    const pending = parsePendingSwitch(fresh.pending_switch_json);
    if (pending && pending.transport !== "continue") {
      this.store.updateStageRun(fresh.id, {
        spawn_nonce: null,
        workspace_creation_nonce: null,
        unreconciled_nonce: null,
        updated_at: now,
      });
      this.store.clearPendingStagePrompt(fresh.id);
      queueMicrotask(() => {
        const current = this.store.getStageRun(fresh.id);
        if (!current || current.status !== "starting" || current.paseo_agent_id || current.spawn_nonce
          || !this.runIsCurrent(current.id, "starting", current.candidate_index)) return;
        const plan = parsePendingSwitch(current.pending_switch_json);
        if (!plan || plan.transport === "continue") return;
        void this.continuePendingSwitch(current, stage, task, plan);
      });
      return;
    }
    this.store.revokeRunTokens(fresh.id, now);
    const token = this.issueToken(fresh, stage, now);
    this.store.updateStageRun(fresh.id, {
      spawn_nonce: null,
      workspace_creation_nonce: null,
      unreconciled_nonce: null,
      updated_at: now,
    });
    this.store.clearPendingStagePrompt(fresh.id);
    this.deferredTokens.set(fresh.id, token);
    queueMicrotask(() => {
      const current = this.store.getStageRun(fresh.id);
      if (!current || current.status !== "starting" || current.paseo_agent_id || current.spawn_nonce
        || !this.runIsCurrent(current.id, "starting", current.candidate_index)) return;
      void this.spawnAgent(current, this.deferredTokens.get(current.id) ?? token);
    });
  }

  private workspaceSourceRun(taskId: string, owner: TaskStageRow, hint: StageRunRow): StageRunRow | null {
    const rows = this.store.listStageRuns(taskId).filter((item) => item.task_stage_id === owner.id && (item.paseo_agent_id || item.paseo_workspace_id));
    if (hint.task_stage_id === owner.id && (hint.paseo_agent_id || hint.paseo_workspace_id)) {
      const index = rows.findIndex((item) => item.id === hint.id);
      if (index >= 0) {
        const current = rows[index];
        if (current) rows[index] = { ...current, ...hint, paseo_workspace_id: hint.paseo_workspace_id ?? current.paseo_workspace_id };
      } else {
        rows.push(hint);
      }
    }
    rows.sort((left, right) => {
      if (left.started_at !== right.started_at) return left.started_at < right.started_at ? 1 : -1;
      return left.id < right.id ? 1 : -1;
    });
    if (rows[0]) return rows[0];
    const carried = owner.carried_workspace_run_id ? this.store.getStageRun(owner.carried_workspace_run_id) : null;
    return carried?.task_id === taskId && carried.paseo_workspace_id ? carried : null;
  }

  private workspaceBinding(run: StageRunRow, created: CreatedAgent & { endpointGeneration: number }, placement: WorkspacePlacement) {
    return {
      ...spawnWorkspaceBinding(run, created.workspaceId || (placement.mode === "reuse" ? placement.workspaceId : null)),
      paseo_endpoint_generation: created.endpointGeneration,
      ...(placement.mode === "reuse" && created.cwd ? { cwd: created.cwd } : {}),
    };
  }

  private agentOptions(
    stage: TaskStageRow,
    run: StageRunRow,
    token: string,
    selected: ModelCandidate,
    respawn: boolean,
    nonce: string,
    connectionId: string,
    placement: WorkspacePlacement,
    cwd: string,
    promptTemplate: string,
  ): CreateAgentOptions {
    const task = this.requireTask(run.task_id);
    const normalizedTitle = task.title.replace(/\r\n|[\r\n\u2028\u2029]/g, " ").trim();
    const project = this.store.getProject(task.project_id);
    const enabled = effectiveWorktreeEnabled(task, project);
    const base = effectiveWorktreeBase(task, project);
    const inject = this.injectsFolioMcp(connectionId);
    const branch = `folio/${shortTaskId(task.id)}-s${stage.position}-a${run.attempt}${respawn ? `-f${run.candidate_index + 1}` : ""}-n${nonce.slice(-6)}`;
    // An unattended mode already runs every tool without prompts. Some providers (omp) reject
    // toolPolicy outright, so only send preapprovals when the mode would otherwise ask.
    const unattended = selected.modeId != null && selected.modeId === getUnattendedModeId(selected.provider.split("/")[0] ?? "");
    const tools = this.stageTools(task, stage);
    const env: Record<string, string> = {
      FOLIO_BASE_URL: this.agentBaseUrl,
      FOLIO_TASK_ID: task.id,
      FOLIO_STAGE_RUN_ID: run.id,
    };
    if (inject) env.FOLIO_TOKEN = token;
    const startup = startupPrompt(task.id, normalizedTitle, promptTemplate);
    const waitResume = waitResumeText(this.store, run.id);
    const prompt = waitResume ? `${startup}\n\n${waitResume}` : startup;
    return {
      provider: selected.provider,
      cwd,
      title: truncateUtf16(`[${shortTaskId(task.id)}] ${stage.name} - ${task.title}`, TITLE_UNITS),
      prompt,
      modeId: selected.modeId ?? null,
      thinkingOptionId: selected.thinkingOptionId ?? null,
      idempotencyKey: `${run.id}:${nonce}`,
      labels: {
        "folio.run_id": run.id,
        "folio.spawn_nonce": nonce,
        "folio.task_id": task.id,
        "folio.stage_id": stage.id,
        // Not a secret. In-place continuation reads it back because the normalized agent has no mcpServers field.
        ...(inject ? { "folio.mcp": "1" } : {}),
      },
      env,
      ...(inject
        ? {
            mcpServers: {
              folio: {
                type: "http",
                url: `${this.agentBaseUrl}/api/agent/v1/mcp`,
                headers: { Authorization: `Bearer ${token}` },
              },
            },
          }
        : {}),
      ...(inject && !unattended ? { toolPolicy: { preapproved: tools.map((tool) => ({ kind: "mcp" as const, server: "folio", tool })) } } : {}),
      ...(placement.mode === "reuse"
        ? { workspaceId: placement.workspaceId }
        : enabled && (placement.mode === "branch-off" || (placement.mode === "local" && stage.isolate_workspace === 1))
          ? { worktree: branchOffWorktree(branch, base) }
          : {}),
    };
  }

  private injectsFolioMcp(connectionId: string): boolean {
    return this.store.getConnection(connectionId)?.inject_folio_mcp !== 0;
  }

  private stageTools(task: TaskRow, stage: TaskStageRow): string[] {
    const tools: string[] = [...STAGE_TOOLS];
    tools.push("wait_for_task_events");
    if (stage.allow_agent_spawn_tasks === 1) tools.push("spawn_child_tasks");
    const earlier = this.store.listTaskStages(task.id).some((item) => item.position < stage.position);
    if (earlier) tools.push("reject_stage");
    if (stage.allow_agent_edit_task === 1) tools.push("update_task");
    if (stage.allow_agent_edit_future_stages === 1) tools.push("patch_task_workflow");
    if (stage.allow_agent_submit_setup_proposal === 1) tools.push("get_setup_context", "list_setup_history", "read_setup_history_session", "submit_setup_proposal");
    return tools;
  }

  private assertRunCanEditContent(actor: { taskId: string; stageRunId: string; tokenId: string }): { task: TaskRow; run: StageRunRow; stage: TaskStageRow } {
    const token = this.store.getRunToken(actor.tokenId);
    const task = this.store.getTask(actor.taskId);
    const run = this.store.getStageRun(actor.stageRunId);
    const open = run != null && OPEN_RUN_STATUS[run.status] === true;
    if (
      !token
      || token.revoked_at !== null
      || token.task_id !== actor.taskId
      || token.stage_run_id !== actor.stageRunId
      || !task
      || !run
      || run.task_id !== actor.taskId
      || task.current_run_id !== run.id
    ) {
      throw new HttpError(401, "agent_auth", "令牌无效或已吊销。");
    }
    if (!open) throw new HttpError(409, "not_active", "这次运行已经结束。");
    if (task.status === "done" || task.workflow_state === "completed") {
      throw new HttpError(409, "already_done", "任务已完成，不能再改需求正文。");
    }
    const stage = this.store.getTaskStage(run.task_stage_id);
    if (!stage || stage.task_id !== task.id) throw new HttpError(401, "agent_auth", "令牌无效或已吊销。");
    if (stage.allow_agent_edit_task !== 1) {
      throw new HttpError(403, "agent_edit_task_disabled", "当前阶段未开启允许 Agent 编辑任务需求正文的权限。");
    }
    return { task, run, stage };
  }

  private issueToken(run: StageRunRow, stage: TaskStageRow, now: string): string {
    const token = `folio_run_${randomBytes(24).toString("base64url")}`;
    this.store.insertRunToken({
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

  private assertCanDeliver(run: StageRunRow, actor: WorkflowActor): void {
    if (OPEN_RUN_STATUS[run.status] !== true) throw new HttpError(409, "not_active", "这个阶段运行不能再交付。");
    this.assertPaseoAction(run, actor);
    if (actor.kind === "system") {
      if (run.kind !== "delay" || run.status !== "waiting_timer") {
        throw new HttpError(403, "forbidden", "定时器只能交付到期的定时阶段。");
      }
      return;
    }
    if (actor.kind === "agent") {
      if (actor.stageRunId && actor.stageRunId !== run.id) {
        throw new HttpError(403, "forbidden", "代理只能交付自己的阶段运行。");
      }
      if (!actor.stageRunId && actor.allowWorkflowAdmin !== true) {
        throw new HttpError(403, "forbidden", "代理只能交付自己的阶段运行。");
      }
      if (run.kind === "delay" && actor.allowWorkflowAdmin !== true) {
        throw new HttpError(403, "forbidden", "代理不能交付定时等待阶段。");
      }
      if (run.kind === "human_only" && actor.allowHumanStage !== true) {
        throw new HttpError(403, "forbidden", "代理不能交付纯人工阶段。");
      }
      return;
    }
    if (actor.kind !== "human") throw new HttpError(403, "forbidden", "不能交付这个阶段。");
  }

  private assertPaseoAction(run: StageRunRow | null, actor: WorkflowActor): void {
    if (run?.paseo_unreachable_at && !ownUnreachableRun(run, actor)) {
      throw new HttpError(409, "paseo_unreachable", "与 Paseo 通信中断，恢复查证前不能执行此操作。");
    }
  }

  private unmetBlocks(taskId: string): TaskLinkRow[] {
    return this.store.listBlockLinks().filter((link) => link.target_task_id === taskId && !isBlockSatisfied(this.store, link));
  }

  private markWaiting(task: TaskRow, links: TaskLinkRow[], stageId?: string, rejectionJson?: string | null): void {
    const now = this.stamp();
    const detail = links
      .map((link) => {
        const source = this.store.getTask(link.source_task_id);
        const stage = link.unlock_stage_id ? this.store.getTaskStage(link.unlock_stage_id) : null;
        return `${source?.title ?? link.source_task_id}${stage ? ` 的${stage.name}` : "完成"}`;
      })
      .join("、");
    const held = this.humanBlockHeld(task);
    const waitingStatus = task.status === "done" ? "backlog" : held ? "blocked" : stageId ? "in_progress" : task.status;
    this.store.updateTask(task.id, {
      workflow_state: "waiting_dependencies",
      status: waitingStatus,
      ...(stageId ? { current_stage_id: stageId, current_run_id: null } : {}),
      ...(rejectionJson !== undefined ? { pending_stage_rejection_json: rejectionJson } : {}),
      updated_at: now,
    });
    this.activity(task.id, { kind: "system", name: "Folio" }, "waiting_dependencies", `等待上游：${detail}`);
  }

  private candidates(stage: TaskStageRow): ModelCandidate[] {
    let parsed: unknown;
    try {
      parsed = JSON.parse(stage.model_candidates_json);
    } catch {
      parsed = [];
    }
    const list = Array.isArray(parsed)
      ? parsed.flatMap((item) => {
          if (!item || typeof item !== "object") return [];
          const record = item as { provider?: unknown; modeId?: unknown; thinkingOptionId?: unknown };
          if (typeof record.provider !== "string" || record.provider.trim() === "") return [];
          return [{
            provider: record.provider.trim(),
            modeId: typeof record.modeId === "string" ? record.modeId : null,
            thinkingOptionId: typeof record.thinkingOptionId === "string" ? record.thinkingOptionId : null,
          }];
        })
      : [];
    const unique = uniqueCandidates(list);
    if (unique.length > 0) return unique;
    if (!stage.provider) return [];
    return [{ provider: stage.provider, modeId: stage.mode_id, thinkingOptionId: stage.thinking_option_id }];
  }

  private stageEnvGaps(stage: TaskStageRow, project: ProjectRow): StageEnvGap[] {
    const gaps: StageEnvGap[] = [];
    if (!(stage.connection_id ?? project.default_connection_id ?? "").trim()) gaps.push("connection");
    if (!(stage.cwd || project.default_cwd || "").trim()) gaps.push("cwd");
    if (this.candidates(stage).length === 0) gaps.push("model");
    return gaps;
  }

  /** A follower that already has an owner workspace is not blocked at start; spawn resolves the reuse. */
  private reusesExistingWorkspace(task: TaskRow, stage: TaskStageRow): boolean {
    const project = this.store.getProject(task.project_id);
    if (!project || !effectiveWorktreeEnabled(task, project)) return false;
    const stages = this.store.listTaskStages(task.id);
    const roles = isolationRoles(stages.map((item) => ({
      position: item.position,
      kind: item.kind,
      isolateWorkspace: item.isolate_workspace === 1,
      groupKey: isolationGroupKey(item.connection_id ?? project.default_connection_id ?? null, item.cwd || project.default_cwd || null),
    })));
    const role = roles.get(stage.position);
    if (role?.role !== "follower") return false;
    const owner = stages.find((item) => item.position === role.ownerPosition);
    if (!owner) return false;
    const carried = owner.carried_workspace_run_id ? this.store.getStageRun(owner.carried_workspace_run_id) : null;
    if (carried?.task_id === task.id && carried.paseo_workspace_id) return true;
    return this.store.listStageRuns(task.id).some((run) => run.task_stage_id === owner.id && Boolean(run.paseo_agent_id || run.paseo_workspace_id));
  }

  private activity(taskId: string, actor: WorkflowActor, kind: string, body: string, at = this.stamp(), id = newId("act")): string {
    this.store.insertActivity({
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

  private requireTask(taskId: string): TaskRow {
    const task = this.store.getTask(taskId);
    if (!task) throw new HttpError(404, "not_found", "任务不存在。");
    return task;
  }

  private exclusive<T>(runId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(runId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    this.chains.set(runId, settled);
    void settled.then(() => {
      if (this.chains.get(runId) === settled) this.chains.delete(runId);
    });
    return next;
  }

  private armTimers(): void {
    if (this.timerPollMs > 0 && !this.timer) {
      this.timer = setInterval(() => {
        this.kickTimers();
      }, this.timerPollMs);
      this.timer.unref();
    }
  }

  private async reconcileRun(runId: string): Promise<void> {
    if (this.stopped || this.launching.has(runId)) return;
    // Startup scans await other runs; a retry may have dispatched this run meanwhile.
    const run = this.observedRun(runId);
    if (!run) return;
    const connectionId = run.connection_id;
    if (!connectionId || !this.observations.ready(connectionId)) {
      this.markUnreachable(run, "连接尚未就绪。");
      if (run.status === "starting" || run.status === "running") this.observations.retry(run.id, this.directoryRetryMs);
      return;
    }
    if ((run.paseo_agent_id || run.paseo_workspace_id || run.spawn_nonce) && !this.runOnCurrentEndpoint(run)) {
      this.markUnreachable(run, RETARGETED_RUN);
      return;
    }
    const pendingContinue = parsePendingSwitch(run.pending_switch_json);
    if (pendingContinue?.transport === "continue" && pendingContinue.phase === "intent" && run.paseo_agent_id) {
      // Hold the run lock across the host call. A directory check from this same
      // reconnect must not settle the armed switch before that call returns.
      await this.exclusive(run.id, async () => {
        const fresh = this.store.getStageRun(run.id);
        const pending = fresh ? parsePendingSwitch(fresh.pending_switch_json) : null;
        if (!fresh || fresh.status !== "running" || !fresh.paseo_agent_id || !fresh.connection_id
          || pending?.transport !== "continue" || pending.phase !== "intent" || !this.runOnCurrentEndpoint(fresh)) return;
        await this.resumeProviderContinue(
          fresh, pending, fresh.connection_id, fresh.paseo_agent_id,
          { provider: pending.targetProvider, modeId: pending.targetModeId, thinkingOptionId: pending.targetThinkingOptionId },
          pending.targetCandidateIndex, fresh.provider ?? "", metaOf(pending), pending.reason, pending.lastMessage,
          () => {
            const current = this.store.getStageRun(fresh.id) ?? fresh;
            if (current.status !== "running" || !this.runOnCurrentEndpoint(current)) {
              if (current.status === "running") this.markUnreachable(current, RETARGETED_RUN);
              return false;
            }
            return Boolean(current.connection_id && this.observations.ready(current.connection_id));
          },
        );
      });
      return;
    }
    const target = this.observationTarget(run);
    if (target) await this.requestLiveCheck(target);
    else if (run.status === "starting") await this.recoverStarting(run, connectionId);
    else this.markUnreachable(run, "当前运行缺少可用于查证的代理标识。");
  }

  private enforceCapacity(taskId: string): void {
    const task = this.store.getTask(taskId);
    if (!task || !this.occupiesSlot(task)) return;
    const project = this.store.getProject(task.project_id);
    if (!project) return;
    const projectFull = project.max_concurrency > 0 && this.store.countRunningTasks(project.id, task.id) >= project.max_concurrency;
    const stage = task.current_stage_id ? this.store.getTaskStage(task.current_stage_id) : null;
    const bucket = stage ? stageBucket(stageLimitOf(stage)) : null;
    const stageFull = stage != null && this.stageBucketFull(stage, project.id, task.id);
    if (!projectFull && !stageFull) return;
    const now = this.stamp();
    this.store.transaction(() => {
      const fresh = this.store.getTask(task.id);
      if (!fresh) return;
      this.cancelOpenRuns(task.id, now);
      this.store.revokeTaskRunTokens(task.id, now);
      // 换到满槽项目会取消当前运行。看板上的人工受阻要留到人自己改状态，否则新运行交付会直接结单。
      const humanHeld = this.humanBlockHeld(fresh);
      this.store.updateTask(task.id, {
        workflow_state: "waiting_slot",
        status: fresh.status === "done" ? "backlog" : humanHeld ? "blocked" : "in_progress",
        current_run_id: null,
        updated_at: now,
      });
      const body = projectFull
        ? "换到的项目已经满槽，任务重新排队。"
        : bucket?.concurrencyKey
          ? `换到的项目里共享并发键「${bucket.concurrencyKey}」已满，任务重新排队。`
          : "换到的项目里该阶段并发已满，任务重新排队。";
      this.activity(task.id, { kind: "system", name: "Folio" }, "waiting_slot", body);
    });
  }

  private occupiesSlot(task: TaskRow): boolean {
    const current = task.current_run_id ? this.store.getStageRun(task.current_run_id) : null;
    if (current && isUnreconciledRun(current) && !current.paseo_agent_id) return false;
    if (task.workflow_state === "running") return true;
    if (task.workflow_state === "blocked" && current) {
      return current.status === "running" || current.status === "starting";
    }
    return false;
  }

  private cancelOpenRuns(taskId: string, now: string): void {
    for (const run of this.openRuns(taskId)) {
      this.store.updateStageRun(run.id, { status: "canceled", finished_at: now, updated_at: now, reuse_baseline_json: null });
      this.advanceTurnGeneration(run.id);
      this.store.revokeRunTokens(run.id, now);
      this.forgetRun(run.id);
    }
    this.store.revokeTaskRunTokens(taskId, now);
  }

  private openRuns(taskId: string): StageRunRow[] {
    return this.store.listStageRuns(taskId).filter((run) => OPEN_RUN_STATUS[run.status] === true);
  }

  private runIsCurrent(runId: string, status: StageRunRow["status"], candidateIndex: number): boolean {
    const run = this.store.getStageRun(runId);
    const task = run ? this.store.getTask(run.task_id) : null;
    return Boolean(run && task && !isTaskClosed(task) && task.current_run_id === run.id && run.status === status && run.candidate_index === candidateIndex);
  }

  private runStillOpen(
    runId: string,
    status: StageRunRow["status"],
    candidateIndex: number,
    generation: number,
  ): boolean {
    if (this.turnGenerationOf(runId) !== generation) return false;
    const run = this.store.getStageRun(runId);
    if (
      !run
      || run.auto_reject_parked === 1
      || run.status !== status
      || run.candidate_index !== candidateIndex
    ) return false;
    const task = this.store.getTask(run.task_id);
    return task?.current_run_id === run.id;
  }

  private forgetRun(runId: string): void {
    this.tracked.delete(runId);
    this.watches.delete(runId);
    this.baselines.delete(runId);
    this.unresolvedCommentProofs.delete(runId);
    this.observations.forget(runId);
    this.deferredTokens.delete(runId);
    this.directoryTerminal.delete(runId);
    this.missingStartProbes.delete(runId);
    this.clearCreateConfirm(runId);
    const run = this.store.getStageRun(runId);
    if (run?.connection_id && run.paseo_agent_id) this.agentNotes.delete(`${run.connection_id}:${run.paseo_agent_id}`);
  }

  private backfillWorkspace(run: StageRunRow, agent: NormalizedAgent, endpointGeneration: number): void {
    if (run.paseo_workspace_id?.trim()) return;
    const workspaceId = agent.workspaceId?.trim() ?? "";
    if (!workspaceId) return;
    this.store.updateStageRun(run.id, { ...spawnWorkspaceBinding(run, workspaceId), paseo_endpoint_generation: endpointGeneration, updated_at: this.stamp() });
  }

  private noteAgent(connectionId: string, agent: NormalizedAgent, candidateIndex: number): boolean {
    const key = `${connectionId}:${agent.id}`;
    const lastError = agent.lastError ?? "";
    const turnId = agent.activeTurn?.turnId ?? null;
    const prev = this.agentNotes.get(key);
    if (prev && agent.updatedAt < prev.updatedAt) return false;
    if (prev?.consumedError && lastError === prev.consumedError && agent.updatedAt <= prev.updatedAt && candidateIndex !== prev.candidateIndex) {
      return false;
    }
    if (
      prev &&
      agent.updatedAt === prev.updatedAt &&
      lastError === prev.lastError &&
      agent.status === prev.status &&
      agent.pendingPermissions.length === prev.permissions
      && turnId === prev.turnId
    ) {
      return false;
    }
    this.agentNotes.set(key, {
      turnId,
      updatedAt: agent.updatedAt,
      lastError,
      status: agent.status,
      permissions: agent.pendingPermissions.length,
      candidateIndex,
      consumedError: prev?.consumedError ?? null,
    });
    return true;
  }

  private consumeAgentError(run: StageRunRow, error: string): void {
    if (!run.connection_id || !run.paseo_agent_id) return;
    const key = `${run.connection_id}:${run.paseo_agent_id}`;
    const prev = this.agentNotes.get(key);
    this.agentNotes.set(key, {
      turnId: prev?.turnId ?? null,
      updatedAt: prev?.updatedAt ?? this.stamp(),
      lastError: error,
      status: prev?.status ?? "error",
      permissions: prev?.permissions ?? 0,
      candidateIndex: run.candidate_index,
      consumedError: error,
    });
  }

  private claimQuotaSwitch(run: StageRunRow, turnId: string, error: string): boolean {
    const baseline = this.baselines.get(run.id);
    // A switch moves the claim generation. The same turn must not be parked again
    // when the host replays the error that already caused that switch.
    if (baseline?.turnId && baseline.turnId === turnId && (baseline.lastError ?? "") === error) return false;
    const generation = parseHistory(run.fallback_history_json).length;
    const key = `${run.connection_id ?? ""}:${run.paseo_agent_id ?? ""}:switch:${generation}:turn:${turnId}`;
    if (this.consumedQuota.has(key)) return false;
    this.consumedQuota.add(key);
    return true;
  }

  private async mergedRunError(run: StageRunRow, reported: string | null): Promise<string | null> {
    const generation = this.turnGenerationOf(run.id);
    let agent: NormalizedAgent | null = null;
    if (run.connection_id && run.paseo_agent_id) {
      const answer = await this.observations.inspect(run.connection_id, run.paseo_agent_id);
      if (answer.ok) agent = answer.value;
    }
    if (!this.runStillOpen(run.id, "running", run.candidate_index, generation)) return null;
    const snapshot = agent?.lastError ?? null;
    const current = agent ? this.quotaFailureIsCurrent(run, agent) : false;
    return current && this.faultMatches(snapshot, run.provider)
      ? snapshot
      : this.faultMatches(reported, run.provider)
        ? reported
        : reported ?? (current ? snapshot : null);
  }

  private resumeRun(run: StageRunRow, follow = true, keepParkedMessage = false): void {
    if (run.auto_reject_parked === 1) return;
    const now = this.stamp();
    const task = this.store.getTask(run.task_id);
    if (!task || task.current_run_id !== run.id) return;
    this.store.transaction(() => {
      const freshRun = this.store.getStageRun(run.id);
      const freshTask = this.store.getTask(run.task_id);
      if (!freshRun || !freshTask || freshTask.current_run_id !== freshRun.id || freshRun.auto_reject_parked === 1) return;
      // 人工在看板上标的受阻只写 status。目录重新 running，以及权限把 workflow_state 写成 blocked 后再恢复，都不能把这次受阻清掉。
      const humanHeld = this.humanBlockHeld(freshTask);
      // A late first binding can still be in `starting` until a live check.
      // A replacement already has a running origin, recorded before its respawn.
      const firstActivation = freshRun.status === "starting" && !parseHistory(freshRun.fallback_history_json).some(({ mode }) => mode === "respawn");
      const clearLastMessage = !keepParkedMessage && (freshRun.status === "awaiting_delivery" || freshRun.status === "waiting_human");
      this.store.updateStageRun(freshRun.id, { status: "running", error: null, paseo_runtime_collected: 0,
        ...(clearLastMessage ? { last_message: null } : {}),
        ...(firstActivation ? { started_at: now } : {}), updated_at: now });
      this.store.updateTask(freshTask.id, {
        workflow_state: "running",
        ...(humanHeld ? {} : { status: "in_progress" as const }),
        updated_at: now,
      });
    });
    this.activity(run.task_id, { kind: "system", name: "Folio" }, "stage_resumed", "Paseo 里的代理继续运行，阶段恢复跟踪。");
    if (follow && !this.tracked.has(run.id)) this.follow(run.id);
  }
}

function shortTaskId(id: string): string {
  const raw = id.startsWith("tsk_") ? id.slice(4) : id;
  return raw.slice(0, 12);
}

function resolveAgentRejectTarget(stage: TaskStageRow, stages: TaskStageRow[], raw: unknown): TaskStageRow {
  const omitted = raw === undefined || raw === null || raw === "";
  if (!omitted) {
    if (typeof raw !== "string") throw new HttpError(400, "bad_stage", "打回目标阶段不存在。");
    const target = stages.find((item) => item.id === raw.trim());
    if (!target || target.task_id !== stage.task_id) throw new HttpError(400, "bad_stage", "打回目标阶段不存在。");
    if (target.position >= stage.position) throw new HttpError(400, "bad_stage", "只能打回到更早的阶段。");
    return target;
  }
  if (stage.default_reject_position == null) throw new HttpError(400, "reject_target_required", "没有默认打回目标，必须指定更早的阶段。");
  const target = stages.find((item) => item.position === stage.default_reject_position);
  if (!target || target.position >= stage.position) throw new HttpError(400, "bad_stage", "只能打回到更早的阶段。");
  return target;
}

function stageRejectionJson(comment: CommentRow & { actor_type: StageRejection["actorType"] }, sourceStage: TaskStageRow, candidateIndex?: number): string {
  return JSON.stringify({
    commentId: comment.id,
    sourceRunId: comment.stage_run_id,
    sourceStageId: sourceStage.id,
    sourceStageName: sourceStage.name,
    actorType: comment.actor_type,
    actorName: comment.actor_name,
    reason: comment.body,
    at: comment.created_at,
    ...(candidateIndex === undefined ? {} : { candidateIndex }),
  } satisfies StageRejection);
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

function continuationText(reason: string, lastMessage: string | null, inject: boolean): string {
  return [
    `The previous model was interrupted by quota or rate limits: ${reason}`,
    lastMessage ? `Output before the interruption:\n${lastMessage}` : "",
    inject ? "Resume from where you left off, complete this stage and call deliver_stage." : "Resume from where you left off and complete this stage.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

const STAGE_FIRST_READ = 'First read this task\'s compact stage context from Folio (get_task_context, mode: "stage"), then follow its instructions to complete the current stage.';

function appendStageInstructions(lead: string, promptTemplate: string): string {
  if (promptTemplate.trim() === "") return lead;
  return `${lead}\n\nStage instructions:\n${promptTemplate}`;
}

function stagePromptRecord(prompt: string): string {
  return prompt.trim() === "" ? "" : prompt;
}

function reuseStagePrompt(currentPrompt: string, lastConfirmed: string | null): { messagePrompt: string; record: string } {
  const record = stagePromptRecord(currentPrompt);
  const unchanged = record !== "" && lastConfirmed !== null && lastConfirmed === currentPrompt;
  return { messagePrompt: unchanged || record === "" ? "" : currentPrompt, record };
}

function startupPrompt(taskId: string, normalizedTitle: string, promptTemplate: string): string {
  return appendStageInstructions(`Task ID: ${taskId}\nTitle: ${normalizedTitle}\n\n${STAGE_FIRST_READ}`, promptTemplate);
}

function reuseContinuation(stageName: string, attempt: number, runId: string, inject: boolean, promptTemplate: string): string {
  const header = `The task has re-entered "${stageName}" (attempt ${attempt}). Continue in this session and redo the stage using the latest task details and send-back feedback. Current run ID: ${runId}.`
    + (inject ? " When calling Folio tools, omit stageRunId to use the run bound to the current token. Do not pass the old FOLIO_STAGE_RUN_ID." : "");
  return appendStageInstructions(`${header}\n\n${STAGE_FIRST_READ}`, promptTemplate);
}

function currentModel(run: StageRunRow, candidates: ModelCandidate[]): ModelCandidate {
  const provider = run.provider ?? candidates[run.candidate_index]?.provider ?? "";
  const stageItem = candidates[run.candidate_index];
  if (stageItem && stageItem.provider === provider) return stageItem;
  const last = parseHistory(run.fallback_history_json).at(-1);
  if (last && last.toProvider === provider) return { provider, modeId: last.toModeId ?? null, thinkingOptionId: last.toThinkingOptionId ?? null };
  return { provider, modeId: null, thinkingOptionId: null };
}

function switchMeta(from: ModelCandidate, to: ModelCandidate, plan: Extract<ModelSwitchDecision, { action: "switch" }>): SwitchMeta {
  return {
    source: plan.source,
    ruleId: plan.match.ruleId,
    ruleName: plan.match.ruleName,
    fromModeId: from.modeId ?? null,
    fromThinkingOptionId: from.thinkingOptionId ?? null,
    toModeId: to.modeId ?? null,
    toThinkingOptionId: to.thinkingOptionId ?? null,
  };
}

function metaOf(pending: PendingSwitch): SwitchMeta {
  return {
    source: pending.source,
    ruleId: pending.ruleId,
    ruleName: pending.ruleName,
    fromModeId: pending.fromModeId,
    fromThinkingOptionId: pending.fromThinkingOptionId,
    toModeId: pending.toModeId,
    toThinkingOptionId: pending.toThinkingOptionId,
  };
}

function faultHistory(from: ModelCandidate, to: ModelCandidate, reason: string, switchedAt: string, mode: ModelSwitchMode, meta: SwitchMeta): ModelSwitchEvent {
  return {
    fromProvider: from.provider,
    toProvider: to.provider,
    fromModeId: meta.fromModeId,
    fromThinkingOptionId: meta.fromThinkingOptionId,
    toModeId: meta.toModeId,
    toThinkingOptionId: meta.toThinkingOptionId,
    reason,
    switchedAt,
    mode,
    source: meta.source,
    ruleId: meta.ruleId,
    ruleName: meta.ruleName,
  };
}

function respawnHistory(fromProvider: string, pending: PendingSwitch, reason: string, switchedAt: string): ModelSwitchEvent {
  return faultHistory(
    { provider: fromProvider, modeId: pending.fromModeId, thinkingOptionId: pending.fromThinkingOptionId },
    { provider: pending.targetProvider, modeId: pending.toModeId, thinkingOptionId: pending.toThinkingOptionId },
    reason,
    switchedAt,
    "respawn",
    metaOf(pending),
  );
}

function skipSentence(reason: "disabled" | "no_target" | "max_switches_reached" | "all_targets_in_cooldown", ruleName: string): string {
  const rule = `命中规则「${ruleName}」`;
  if (reason === "disabled") return `${rule}，自动切模型已关闭，阶段停靠。`;
  if (reason === "no_target") return `${rule}，没有可切换的目标模型，阶段停靠。`;
  if (reason === "max_switches_reached") return `${rule}，已达本次运行自动切换上限，阶段停靠。`;
  return `${rule}，候选模型都在冷却中，阶段停靠。`;
}

function parseHistory(raw: string): ModelSwitchEvent[] {
  try {
    const value = JSON.parse(raw) as unknown;
    return Array.isArray(value) ? (value as ModelSwitchEvent[]) : [];
  } catch {
    return [];
  }
}

type PendingSwitch = {
  nonce: string;
  targetCandidateIndex: number;
  targetProvider: string;
  targetModeId: string | null;
  targetThinkingOptionId: string | null;
  newTokenId: string;
  newTokenHash: string;
  reason: string;
  lastMessage: string | null;
  oldAgentId: string | null;
  transport?: "respawn" | "continue";
  phase?: "intent" | "armed" | "landed";
  messageId?: string | null;
  resumed?: boolean;
  attempts?: number;
} & SwitchMeta;

function parsePendingSwitch(raw: string | null): PendingSwitch | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<PendingSwitch>;
    if (
      !value ||
      typeof value.nonce !== "string" ||
      typeof value.targetProvider !== "string" ||
      typeof value.targetCandidateIndex !== "number" ||
      typeof value.newTokenId !== "string"
    ) {
      return null;
    }
    return {
      nonce: value.nonce,
      targetCandidateIndex: value.targetCandidateIndex,
      targetProvider: value.targetProvider,
      targetModeId: typeof value.targetModeId === "string" ? value.targetModeId : null,
      targetThinkingOptionId: typeof value.targetThinkingOptionId === "string" ? value.targetThinkingOptionId : null,
      newTokenId: value.newTokenId,
      newTokenHash: typeof value.newTokenHash === "string" ? value.newTokenHash : "",
      reason: typeof value.reason === "string" ? value.reason : "",
      lastMessage: typeof value.lastMessage === "string" ? value.lastMessage : null,
      oldAgentId: typeof value.oldAgentId === "string" ? value.oldAgentId : null,
      transport: value.transport === "continue" ? "continue" : "respawn",
      phase: value.phase === "armed" || value.phase === "landed" || value.phase === "intent" ? value.phase : "intent",
      messageId: typeof value.messageId === "string" ? value.messageId : null,
      resumed: value.resumed === true,
      attempts: typeof value.attempts === "number" && Number.isFinite(value.attempts) ? value.attempts : 0,
      source: value.source === "mapping" || value.source === "global_fallback" || value.source === "stage_candidate" ? value.source : "stage_candidate",
      ruleId: typeof value.ruleId === "string" ? value.ruleId : null,
      ruleName: typeof value.ruleName === "string" ? value.ruleName : null,
      fromModeId: typeof value.fromModeId === "string" ? value.fromModeId : null,
      fromThinkingOptionId: typeof value.fromThinkingOptionId === "string" ? value.fromThinkingOptionId : null,
      toModeId: typeof value.toModeId === "string" ? value.toModeId : null,
      toThinkingOptionId: typeof value.toThinkingOptionId === "string" ? value.toThinkingOptionId : null,
    };
  } catch {
    return null;
  }
}

function commandLooksUnreachable(error: unknown): boolean {
  return commandFailureKind(error) !== "rejected";
}

function agentOnTarget(agent: NormalizedAgent, target: string): boolean {
  if (agent.provider === target) return true;
  const prefix = target.split("/")[0] ?? "";
  return prefix.length > 0 && (agent.provider === prefix || target.startsWith(`${agent.provider}/`));
}

function matchSpawn(agents: NormalizedAgent[], run: StageRunRow, pending: PendingSwitch | null): NormalizedAgent | null {
  if (run.spawn_nonce) return agents.find((agent) => agent.labels?.["folio.spawn_nonce"] === run.spawn_nonce) ?? null;
  if (pending) return null;
  return agents.find((agent) => agent.labels?.["folio.run_id"] === run.id) ?? null;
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

function branchOffWorktree(branch: string, base: string | null | undefined): { mode: "branch-off"; newBranch: string; base?: string } {
  if (base == null || base === "") return { mode: "branch-off", newBranch: branch };
  return { mode: "branch-off", newBranch: branch, base };
}

const CONTENT_FIELDS = [
  { key: "title", column: "title", label: "标题", min: 1, max: 160 },
  { key: "description", column: "description", label: "说明", min: 0, max: 20000 },
  { key: "acceptanceCriteria", column: "acceptance_criteria", label: "验收标准", min: 0, max: 4000 },
 ] as const;

const CONTENT_KEYS: Record<string, true> = {
  title: true,
  description: true,
  acceptanceCriteria: true,
  reason: true,
};

type ContentColumn = (typeof CONTENT_FIELDS)[number]["column"];

type ParsedContentEdit = {
  reason: string;
  values: Partial<Record<ContentColumn, string>>;
  provided: Array<(typeof CONTENT_FIELDS)[number]>;
};

type ContentChange = {
  key: (typeof CONTENT_FIELDS)[number]["key"];
  column: ContentColumn;
  label: string;
  before: string;
  after: string;
};

function parseRunContentEdit(body: Record<string, unknown>): ParsedContentEdit {
  const illegal = Object.keys(body).filter((key) => CONTENT_KEYS[key] !== true);
  if (illegal.length > 0) throw new HttpError(403, "forbidden_field", `不能修改字段：${illegal.join("、")}。`);
  if (!Object.hasOwn(body, "reason") || typeof body.reason !== "string" || body.reason.trim().length === 0) {
    throw new HttpError(400, "bad_field", "变更原因不能为空。");
  }
  const reason = body.reason.trim();
  if (reason.length > 2000) throw new HttpError(400, "bad_field", "变更原因太长。");
  const provided = CONTENT_FIELDS.filter((field) => Object.hasOwn(body, field.key) && body[field.key] !== undefined);
  if (provided.length === 0) {
    throw new HttpError(400, "bad_field", "至少需要提供一个要修改的字段（title、description 或 acceptanceCriteria）。");
  }
  const values: ParsedContentEdit["values"] = {};
  for (const field of provided) {
    const value = body[field.key];
    if (typeof value !== "string") throw new HttpError(400, "bad_field", `${field.label}需要是文字。`);
    const trimmed = value.trim();
    if (trimmed.length < field.min) throw new HttpError(400, "bad_field", `${field.label}不能为空。`);
    if (trimmed.length > field.max) throw new HttpError(400, "bad_field", `${field.label}太长。`);
    values[field.column] = trimmed;
  }
  return { reason, values, provided };
}

function changedContent(task: TaskRow, parsed: ParsedContentEdit): ContentChange[] {
  return parsed.provided.flatMap((field) => {
    const after = parsed.values[field.column] ?? "";
    const before = task[field.column];
    if (before === after) return [];
    return [{ key: field.key, column: field.column, label: field.label, before, after }];
  });
}

function contentTrail(reason: string, actorName: string, stageName: string, attempt: number, now: string, changed: ContentChange[]): string {
  const sections = changed.map((item) => `【${item.label}】\n改前：\n${item.before.length === 0 ? "（空）" : item.before}\n改后：\n${item.after.length === 0 ? "（空）" : item.after}`);
  return [
    `[需求正文变更] 原因：${reason}`,
    `操作者：${actorName}（阶段：${stageName} #${attempt}） · 时间：${now}`,
    "",
    sections.join("\n\n"),
  ].join("\n");
}
