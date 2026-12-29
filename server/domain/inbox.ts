import { rejectHardLimit } from "@shared/reject-policy.js";
import { parseResourceResumeJson } from "@shared/resource-pools.js";
import type { FolioLanguage } from "@shared/dto/common.js";
import type { InboxItemDto, InboxRejectRiskDto, InboxWaitingActorDto } from "@shared/dto/inbox.js";
import { TASK_PRIORITY_RANK } from "@shared/dto/task.js";
import type { PaseoSessionFailure, StageWaitConditionDto } from "@shared/dto/workflow.js";
import { isTaskPriority, type TaskStatus } from "@shared/vocab.js";
import type { FolioStore } from "../store/index.js";
import type {
  InboxDispatchRow,
  InboxRunRow,
  InboxStageRow,
  InboxTaskRow,
} from "../store/inbox-queries.js";
import type { ReviewBriefRow } from "../store/review-briefs.js";
import type { TaskRow } from "../store/tasks.js";
import { readRedactor, redactBriefSummary, type ReadRedactor } from "../read-redact.js";
import {
  createInboxBatchContext,
  ensureCurrentStagesLoaded,
  preloadInboxEnrichment,
  type InboxReadLookup,
  type InboxTaskLike,
} from "./inbox-batch.js";
import { closedUpstreamTasks, CREATE_RETRY_EXHAUSTED, humanAcceptanceAction, isBlockSatisfied, observedPermissions, UNRECONCILED_SPAWN_KIND, UNRECONCILED_UNKNOWN_OUTCOME_BODY, UNRECONCILED_UNSUPPORTED_BODY } from "./workflow/rules.js";
import { blockedStageWait } from "./stage-waits.js";
import { isTaskClosed } from "./task-closure.js";
import { parseRuntimeInterrupted, runtimeInterruptedText } from "./runtime-interrupted.js";
import { presentBriefSummary } from "./review-brief-validation.js";

type InboxReason = InboxItemDto["reason"];

type LocalizedDetail = { "zh-CN": string; en: string };

const AWAITING_DELIVERY_DETAIL: LocalizedDetail = {
  "zh-CN": "代理已经停下，但没有调用交付。可以在 Paseo 里继续对话，或在 Folio 里通过或打回；不会自动进入下一阶段。",
  en: "The agent stopped without delivering. Continue the conversation in Paseo, or approve or send back in Folio; it will not advance on its own.",
};
const REVIEW_BRIEF_PENDING_DETAIL: LocalizedDetail = {
  "zh-CN": "已提交待审决策简报，等待人工审阅并拍板。",
  en: "A structured review brief has been submitted and awaits human decision.",
};
const RESOURCE_RESUME_UNKNOWN_DETAIL: LocalizedDetail = {
  "zh-CN": "自动恢复指令已发出但未收到宿主确认，已保留运行预占与阶段交付名额，未自动重发。请前往 Paseo 核对后在任务详情中人工确认。",
  en: "An automatic resume command was sent without host confirmation. Folio kept the run reservation and stage locks without resending. Verify the session in Paseo and reconcile in Task Detail.",
};
const RUNTIME_INTERRUPTED_DETAIL: LocalizedDetail = {
  "zh-CN": "运行中回合被宿主机重启或进程回收打断，未自动续跑。可在 Paseo 继续对话，或在 Folio 里通过或打回。",
  en: "The running turn was interrupted by a host restart or process collection and was not resumed automatically. Continue in Paseo, or approve or send back in Folio.",
};
const EXECUTION_ERROR_HELP: LocalizedDetail = {
  "zh-CN": "可以在 Paseo 里继续，或在 Folio 里通过或打回。",
  en: "Continue in Paseo, or approve or send back in Folio.",
};
const SESSION_FAILURE_DETAILS: Record<PaseoSessionFailure, LocalizedDetail> = {
  archived: {
    "zh-CN": "远端代理已归档，原会话不可继续。请打回当前或更早阶段重做。",
    en: "The remote Agent was archived. Send back to the current or an earlier stage to start again.",
  },
  missing: {
    "zh-CN": "远端代理已不存在，原会话不可继续。请打回当前或更早阶段重做。",
    en: "The remote Agent no longer exists. Send back to the current or an earlier stage to start again.",
  },
  not_resumable: {
    "zh-CN": "远端代理已关闭：无可用持久化会话或提供方不可用。请打回当前或更早阶段重做。",
    en: "The remote Agent closed with no resumable session or its provider is unavailable. Send back to the current or an earlier stage to start again.",
  },
  invalid_workspace: {
    "zh-CN": "原运行所在工作区已归档或不存在，或其目录不可用。请先在 Paseo 恢复工作区，或检查配置后打回重做。",
    en: "The Workspace was archived or is missing, or its directory is unavailable. Restore it in Paseo or check the configuration, then send back.",
  },
};
const PASEO_UNREACHABLE_DETAIL: LocalizedDetail = {
  "zh-CN": "与 Paseo 通信中断，运行保持，恢复后自动查证。期间不能通过或打回。",
  en: "Communication with Paseo is down. The run is kept and will be checked automatically after recovery. Until then, you cannot approve or send back.",
};
const FOLIO_OUTAGE_PREFIX = "与 Paseo 通信中断：";
// `stage_runs.paseo_unreachable_reason` stores the Chinese text of the run that wrote it,
// so reading an old row still needs its English. New errors come from the shared catalog.
const OUTAGE_REASON_EN: Record<string, string> = {
  "配对钥匙无法使用。": "The pairing key cannot be used.",
  "中继没有接通。": "The relay did not connect.",
  "连不上这个地址。": "Cannot reach this address.",
  "守护进程拒绝了认证。": "The daemon rejected authentication.",
  "守护进程缺少当前 SDK 需要的能力。": "The daemon lacks a capability required by the current SDK.",
  "连接超时。": "Connection timed out.",
  "连接失败。": "Connection failed.",
  "未收到 Paseo 答复。": "Paseo did not respond.",
  "连接尚未就绪。": "The connection is not ready.",
  "连接尚未就绪，创建尚未发出。": "The connection is not ready. The create request was not sent.",
  "连接端点已变更，无法继续这次运行。": "The connection endpoint changed. This run cannot resume.",
  "创建回执跨连接代，等待查证。": "The create response arrived after reconnecting. Waiting for verification.",
  "查证期间连接已变化。": "The connection changed during verification.",
  "当前运行缺少可用于查证的代理标识。": "The current run has no Agent ID to verify.",
  "Paseo 连接尚未就绪，没有查证代理。": "The Paseo connection is not ready. The Agent was not verified.",
  "Paseo 端点已变化，没有查证代理。": "The Paseo endpoint changed. The Agent was not verified.",
  "查证期间连接或端点已变化，代理状态未知。": "The connection or endpoint changed during verification. The Agent status is unknown.",
  "查证期间连接会话已变化，代理状态未知。": "The session changed during verification. The Agent status is unknown.",
  "查证期间连接已断开，代理状态未知。": "The connection closed during verification. The Agent status is unknown.",
  "Paseo 连接尚未就绪，没有读取目录。": "The Paseo connection is not ready. The directory was not read.",
  "读取目录期间连接或端点已变化。": "The connection or endpoint changed while reading the directory.",
};

const RANK: Record<InboxReason, number> = {
  permission: 0,
  paseo_unreachable: 0,
  upstream_closed: 0,
  stage_wait_blocked: 0,
  blocked: 1,
  workflow_failed: 1,
  execution_error: 1,
  runtime_interrupted: 1,
  needs_check: 2,
  awaiting_delivery: 2,
  stage_timeout: 2,
  awaiting_review: 3,
};
const RISK_RANK: Record<InboxRejectRiskDto["level"], number> = { none: 0, soft_limit: 1, hard_limit: 2 };

type InboxCore = {
  taskId: string;
  title: string;
  projectName: string;
  status: TaskStatus;
  reason: InboxReason;
  detail: LocalizedDetail;
  updatedAt: string;
  cycleKey: string;
  timeout?: InboxItemDto["timeout"];
};

export type EvaluatedTaskInbox = {
  task: InboxTaskLike;
  chosen: InboxCore;
  currentRun: InboxRunRow | null;
  dispatches: InboxDispatchRow[];
  upstreams: InboxTaskLike[];
  rejectRisk: InboxRejectRiskDto;
  stage: InboxStageRow | null;
  waitingActor: InboxWaitingActorDto;
  cycleKey: string;
  pendingBrief: ReviewBriefRow | null;
};

function createSingleRowLookup(store: FolioStore): InboxReadLookup {
  return {
    getDispatches: (taskId) => store.tasks.listDispatches(taskId),
    getRun: (runId) => store.runs.getStageRun(runId) as InboxRunRow | null,
    getIncomingBlockLinks: (taskId) =>
      typeof store.tasks?.listTaskLinks === "function" ? store.tasks.listTaskLinks(taskId) : [],
    getOutgoingBlockLinks: (taskId) =>
      typeof store.tasks?.listTaskLinks === "function" ? store.tasks.listTaskLinks(taskId) : [],
    getTask: (taskId) => (typeof store.tasks?.getTask === "function" ? store.tasks.getTask(taskId) : null),
    getTaskStage: (stageId) =>
      typeof store.workflow.getTaskStage === "function" ? store.workflow.getTaskStage(stageId) : null,
    getActiveTaskStage: (stageId) =>
      typeof store.workflow.getActiveTaskStage === "function" ? store.workflow.getActiveTaskStage(stageId) : null,
    getActiveTaskStages: (taskId) => store.workflow.listTaskStages(taskId),
    getActiveStageWait: (taskId) =>
      typeof store.workflow.activeStageWait === "function" ? store.workflow.activeStageWait(taskId) : null,
    getStageWaitConditions: (waitId) => store.workflow.stageWaitConditions(waitId),
    getObservedPermissions: (run) => observedPermissions(store, run as Parameters<typeof observedPermissions>[1]),
    getPendingBrief: (taskId, taskStageId) => store.reviewBriefs?.getPendingBriefForTask(taskId, taskStageId) ?? null,
    getBlockingBrief: (taskId, taskStageId) => store.reviewBriefs?.getBlockingBriefForTask(taskId, taskStageId) ?? null,
    getUnreconciledBody: (taskId) =>
      (store.collaboration?.listActivity?.(taskId) ?? []).find((row) => row.kind === UNRECONCILED_SPAWN_KIND)?.body ?? "",
    getActivityTimes: (taskId) => store.collaboration?.listActivity?.(taskId) ?? [],
    getBriefSummaryPrefetch: () => undefined,
    isSetupProposalOpen: () => false,
    stageWaitLookup: {},
    isBlockSatisfied: (link) => isBlockSatisfied(store, link),
    isDeliveredFinalAcceptance: (task, stages) =>
      humanAcceptanceAction(
        store,
        task as TaskRow,
        stages as Parameters<typeof humanAcceptanceAction>[2],
        null,
      )?.kind === "accept_task",
  };
}

export function evaluateTaskInbox(store: FolioStore, taskId: string): EvaluatedTaskInbox | null {
  const task = store.tasks.getTask(taskId);
  if (!task) return null;
  return evaluateTaskInboxForRow(store, task);
}

export function evaluateTasksInboxBatch(
  store: FolioStore,
  tasks: readonly InboxTaskRow[],
  options?: { knownTasksById?: ReadonlyMap<string, InboxTaskRow>; includeStage?: boolean },
): Map<string, EvaluatedTaskInbox> {
  const results = new Map<string, EvaluatedTaskInbox>();
  const redactor = readRedactor(store);
  const active = tasks.filter((task) => task.status !== "done" && !isTaskClosed(task));
  if (active.length === 0) return results;
  const ctx = createInboxBatchContext(store, active, options?.knownTasksById);
  const hitTasks: InboxTaskRow[] = [];
  for (const task of active) {
    const evaluated = evaluateTaskInboxWithLookup(store, task, ctx.lookup, redactor, false);
    if (evaluated) {
      results.set(task.id, evaluated);
      hitTasks.push(task);
    }
  }
  if (options?.includeStage && hitTasks.length > 0) {
    ensureCurrentStagesLoaded(store, ctx, hitTasks);
    for (const evaluated of results.values()) {
      const stage = evaluated.task.current_stage_id
        ? ctx.stagesById.get(evaluated.task.current_stage_id) ?? null
        : null;
      const dispatch = oldestWaitingDispatch(evaluated.chosen.reason, evaluated.dispatches);
      evaluated.stage = stage === null ? null : { ...stage, name: redactor.text(stage.name) };
      evaluated.waitingActor = waitingActor(evaluated.currentRun, stage, dispatch, redactor);
    }
  }
  return results;
}

export function evaluateTaskInboxForRow(store: FolioStore, task: TaskRow | InboxTaskRow): EvaluatedTaskInbox | null {
  const redactor = readRedactor(store);
  if (task.status === "done" || isTaskClosed(task)) return null;
  return evaluateTaskInboxWithLookup(store, task, createSingleRowLookup(store), redactor, true, true);
}

function evaluateTaskInboxWithLookup(
  store: FolioStore,
  task: InboxTaskLike,
  lookup: InboxReadLookup, redactor: ReadRedactor,
  includeStage: boolean,
  singleRow = false,
): EvaluatedTaskInbox | null {
  if (task.status === "done" || isTaskClosed(task)) return null;
  const dispatches = lookup.getDispatches(task.id);
  const currentRun = task.current_run_id ? lookup.getRun(task.current_run_id) : null;
  const unreachable = currentRun != null
    && currentRun.paseo_unreachable_at != null
    && (currentRun.status === "starting" || currentRun.status === "running");
  const candidates: InboxCore[] = [];
  let upstreams: InboxTaskLike[] = [];
  if (task.workflow_state === "waiting_dependencies") {
    if (singleRow) {
      upstreams = typeof store.tasks?.listTaskLinks === "function" && typeof store.tasks?.getTask === "function"
        ? closedUpstreamTasks(store, task.id)
        : [];
    } else {
      const sources = new Map<string, InboxTaskLike>();
      for (const link of lookup.getIncomingBlockLinks(task.id)) {
        if (link.target_task_id !== task.id || lookup.isBlockSatisfied(link)) continue;
        const source = lookup.getTask(link.source_task_id);
        if (source && isTaskClosed(source)) sources.set(source.id, source);
      }
      upstreams = [...sources.values()];
    }
  }
  if (upstreams.length > 0) {
    const upstreamIds = upstreams.map((t) => t.id).sort().join(",");
    candidates.push(item(task, "upstream_closed", {
      "zh-CN": `上游任务 ${upstreams.map(({ title }) => `「${title}」`).join("、")} 已关闭且未满足解锁条件。请移除或修改依赖，或一并关闭本任务。`,
      en: `Upstream tasks ${upstreams.map(({ title }) => `“${title}”`).join(", ")} closed without satisfying the dependency. Remove or change the dependency, or close this task too.`,
    }, `upstream_closed|${upstreamIds}`));
  }
  const waited = task.workflow_state === "waiting_dependencies"
    && (singleRow ? typeof store.workflow.activeStageWait === "function" : true)
    ? blockedStageWait(store, task.id, lookup.stageWaitLookup)
    : null;
  const blockedWaitConditions = waited?.conditions.filter((condition) => condition.blocked) ?? [];
  if (waited && blockedWaitConditions.length > 0) {
    const targetIds = [...new Set(blockedWaitConditions.map((condition) => condition.targetTaskId))].sort().join(",");
    candidates.push(item(task, "stage_wait_blocked", stageWaitBlockedDetail(blockedWaitConditions), `stage_wait_blocked|${waited.id}|${targetIds}`));
  }
  if (unreachable) {
    const reason = currentRun.paseo_unreachable_reason;
    // The history field keeps its original wrapper; only the inbox wrapper changes.
    const inner = reason?.startsWith(FOLIO_OUTAGE_PREFIX) ? reason.slice(FOLIO_OUTAGE_PREFIX.length) : null;
    const englishReason = inner !== null && Object.hasOwn(OUTAGE_REASON_EN, inner) ? OUTAGE_REASON_EN[inner] : inner ?? reason;
    candidates.push(item(task, "paseo_unreachable", reason
      ? {
        "zh-CN": `${PASEO_UNREACHABLE_DETAIL["zh-CN"]}（${reason}）`,
        en: englishReason ? `${PASEO_UNREACHABLE_DETAIL.en} (${englishReason})` : PASEO_UNREACHABLE_DETAIL.en,
      }
      : PASEO_UNREACHABLE_DETAIL, `paseo_unreachable|${currentRun.id}|${currentRun.paseo_unreachable_at}`));
  }
  const workflowPermission = task.workflow_state === "blocked"
    || (currentRun?.status === "running" && lookup.getObservedPermissions(currentRun).length > 0);
  const dispatchPermission = dispatches.some((row) => row.state === "permission");
  const permission = !unreachable && (dispatchPermission || workflowPermission);
  if (permission) {
    const permDispatch = !workflowPermission ? oldestWaitingDispatch("permission", dispatches) : null;
    const permKey = permDispatch
      ? `permission|dispatch:${permDispatch.id}`
      : `permission|${currentRun?.id ?? "none"}`;
    candidates.push(item(task, "permission", {
      "zh-CN": "Paseo 权限或回合需要人在 Paseo 里处理，Folio 不会代批。",
      en: "A Paseo permission or turn needs a human to handle it in Paseo; Folio will not approve on your behalf.",
    }, permKey));
  }
  if (!unreachable && !permission && task.workflow_state === "running" && currentRun?.kind === "agent"
    && currentRun.status === "running" && currentRun.auto_reject_parked !== 1 && currentRun.timeout_escalated_at
    && currentRun.task_stage_id === task.current_stage_id) {
    const stage = lookup.getActiveTaskStage(currentRun.task_stage_id);
    const escalationCount = currentRun.timeout_escalation_count ?? 0;
    candidates.push({ ...item(task, "stage_timeout", {
      "zh-CN": "阶段运行已超过设定阈值。Folio 未取消、重跑或通过。可去 Paseo 检查，也可继续等待或打回重派。",
      en: "The stage exceeded its configured time limit. Folio did not cancel, restart, or approve it. Check Paseo, keep waiting, or send it back.",
    }, `stage_timeout|${currentRun.id}|${escalationCount}|${currentRun.timeout_escalated_at}`), timeout: {
      runId: currentRun.id, escalatedAt: currentRun.timeout_escalated_at, mode: stage?.timeout_escalation ?? "inbox",
    } });
  }
  if (!unreachable && task.workflow_state !== "failed" && task.workflow_state !== "blocked" && task.status === "blocked") {
    candidates.push(item(task, "blocked", { "zh-CN": "任务受阻。", en: "The task is blocked." }, `blocked|${currentRun?.id ?? "none"}`));
  }
  if (dispatches.some((row) => row.state === "unknown" || row.state === "timeout" || row.state === "error")) {
    const checkDispatch = oldestWaitingDispatch("needs_check", dispatches);
    candidates.push(item(task, "needs_check", {
      "zh-CN": "有一次派发的结果需要人确认。超时和中断都不是完成。",
      en: "A dispatch result needs human confirmation. A timeout or interruption is not completion.",
    }, `needs_check|dispatch:${checkDispatch?.id ?? "none"}`));
  }
  if (task.workflow_state === "failed") {
    const failure = currentRun?.paseo_session_failure;
    const exhausted = currentRun?.error?.includes(CREATE_RETRY_EXHAUSTED) === true;
    const detail = failure ? SESSION_FAILURE_DETAILS[failure] : exhausted ? {
      "zh-CN": `${CREATE_RETRY_EXHAUSTED}请打回当前或更早阶段重做。`,
      en: "Automatic create retries are exhausted and the host still has no record of this agent. Send back to the current or an earlier stage.",
    } : null;
    candidates.push(item(task, "workflow_failed", detail ?? {
      "zh-CN": "流程失败，检查原因后可打回当前或更早阶段重做。",
      en: "The workflow failed. Check why before sending back to the current or an earlier stage.",
    }, `workflow_failed|${currentRun?.id ?? "none"}`));
  }
  const rejectRisk = getRejectRisk(task, currentRun);
  const parked: LocalizedDetail | null = rejectRisk.parked
    ? task.auto_reject_count >= rejectRisk.hardLimit
      ? {
        "zh-CN": `自动打回已达硬上限（${task.auto_reject_count}/${rejectRisk.hardLimit}），需要人工通过或打回。`,
        en: `Automatic send-backs have reached the hard limit (${task.auto_reject_count}/${rejectRisk.hardLimit}); a human must approve or send back.`,
      }
      : {
        "zh-CN": "此前因自动打回达到上限而挂起，仍需人工通过或打回。",
        en: "Previously paused at the automatic send-back limit; a human must still approve or send back.",
      }
    : null;
  const executionError = task.workflow_state === "awaiting_delivery"
    && currentRun?.status === "awaiting_delivery"
    && currentRun.error != null
    && currentRun.error !== "";
  const interrupted = !executionError
    && task.workflow_state === "awaiting_delivery"
    && currentRun?.status === "awaiting_delivery"
    && currentRun.runtime_interrupted_json != null;
  const parsedResume = currentRun?.resource_resume_json ? parseResourceResumeJson(currentRun.resource_resume_json) : { ok: true as const, resume: null };
  const activeResume = parsedResume.ok ? parsedResume.resume : null;
  if (currentRun && (currentRun.status === "starting" || currentRun.status === "running" || currentRun.status === "awaiting_delivery") && activeResume?.phase === "unknown") {
    candidates.push(item(
      task,
      "needs_check",
      RESOURCE_RESUME_UNKNOWN_DETAIL,
      `needs_check|resume:${currentRun.id}:${activeResume.messageId}`,
    ));
  }
  const suppressPlainAwaitingDelivery = activeResume != null && (activeResume.phase === "queued" || activeResume.phase === "sending" || activeResume.phase === "unknown");
  const pendingBrief = lookup.getPendingBrief(task.id, task.current_stage_id);
  if (executionError) {
    candidates.push(item(task, "execution_error", {
      "zh-CN": `执行报错：${currentRun.error}。${EXECUTION_ERROR_HELP["zh-CN"]}`,
      en: `Execution error: ${currentRun.error}. ${EXECUTION_ERROR_HELP.en}`,
    }, `execution_error|${currentRun.id}`));
  } else if (interrupted) {
    const info = parseRuntimeInterrupted(currentRun.runtime_interrupted_json);
    candidates.push(item(task, "runtime_interrupted", info ? {
      "zh-CN": runtimeInterruptedText(info, "zh-CN", true),
      en: runtimeInterruptedText(info, "en", true),
    } : RUNTIME_INTERRUPTED_DETAIL, `runtime_interrupted|${currentRun.id}`));
  } else if (task.workflow_state === "awaiting_delivery" && !pendingBrief && !suppressPlainAwaitingDelivery) {
    candidates.push(item(task, "awaiting_delivery", AWAITING_DELIVERY_DETAIL, `awaiting_delivery|${currentRun?.id ?? "none"}`));
  }
  const legacyAgentIdle = currentRun?.kind === "agent"
    && currentRun.status === "waiting_human"
    && currentRun.auto_reject_parked !== 1
    && !pendingBrief
    && !suppressPlainAwaitingDelivery;
  if (legacyAgentIdle) {
    candidates.push(item(task, "awaiting_delivery", AWAITING_DELIVERY_DETAIL, `awaiting_delivery|${currentRun.id}`));
  }
  if (pendingBrief) {
    candidates.push(item(
      task,
      "awaiting_review",
      REVIEW_BRIEF_PENDING_DETAIL,
      `awaiting_review|brief:${pendingBrief.id}|rev:${pendingBrief.latest_rev}`,
    ));
  }
  const reviewCycleKey = `awaiting_review|${task.current_stage_id ?? "none"}|${currentRun?.id ?? "none"}|${rejectRisk.parked ? "parked" : "normal"}`;
  // waiting_timer 是正常的定时等待，不是失败或阻塞，不进收件箱。
  // 末段非人工阶段在 auto_advance=1（或 delay）交付或到期后直接完成，不再为结单进入待验收。
  // 末段显式 auto_advance=0 仍停在 waiting_human，继续出现在待验收。
  if (task.workflow_state === "waiting_human" && !legacyAgentIdle) {
    candidates.push(item(task, "awaiting_review", parked ?? {
      "zh-CN": "流程停在人工节点，需要在 Folio 里通过或打回。",
      en: "The workflow is waiting at a human stage. Approve or send back in Folio.",
    }, reviewCycleKey));
  }
  const activeCreateRetry = (() => {
    if (!currentRun?.resource_resume_json) return false;
    const parsed = parseResourceResumeJson(currentRun.resource_resume_json);
    return Boolean(parsed.ok && parsed.resume?.kind === "create_retry" && (parsed.resume.phase === "queued" || parsed.resume.phase === "sending"));
  })();
  if (
    task.workflow_state !== "waiting_slot"
    && !activeCreateRetry
    && currentRun?.status === "starting"
    && currentRun.unreconciled_nonce != null
    && currentRun.unreconciled_nonce === currentRun.spawn_nonce
  ) {
    const reasonBody = lookup.getUnreconciledBody(task.id);
    const unreconciledDetail = reasonBody === UNRECONCILED_UNKNOWN_OUTCOME_BODY
      ? {
        "zh-CN": UNRECONCILED_UNKNOWN_OUTCOME_BODY,
        en: "The remote create outcome is unknown, so Folio did not retry automatically. The original token is kept. Check Paseo first; if you confirm it never started, send the stage back.",
      }
      : reasonBody === UNRECONCILED_UNSUPPORTED_BODY
        ? {
          "zh-CN": UNRECONCILED_UNSUPPORTED_BODY,
          en: "This host has no creation ledger, so Folio did not retry automatically. The original token is kept. Check Paseo first; if you confirm it never started, send the stage back.",
        }
        : {
          "zh-CN": "暂未在 Paseo 目录找到原代理，已保留原令牌等待自动对账；如确认远端未启动，可打回重做。",
          en: "The original Agent is not in the Paseo directory yet. Its token is kept for automatic reconciliation. If you confirm it did not start remotely, you can send it back.",
        };
    candidates.push(item(task, "needs_check", unreconciledDetail, `needs_check|${currentRun.id}`));
  }
  // waiting_timer 的 status 也是 awaiting_review，但它到期自动推进，不进收件箱。
  if (task.status === "awaiting_review" && task.workflow_state !== "waiting_timer") {
    candidates.push(item(task, "awaiting_review", parked ?? {
      "zh-CN": "等待人工验收。回合结束不等于通过。",
      en: "Waiting for human acceptance. A finished turn is not an approval.",
    }, reviewCycleKey));
  }
  candidates.sort((a, b) => RANK[a.reason] - RANK[b.reason]);
  const chosen = candidates[0];
  if (!chosen) return null;
  let stage: InboxStageRow | null = null;
  if (includeStage && task.current_stage_id) {
    stage = lookup.getTaskStage(task.current_stage_id)
      ?? (singleRow ? (store.workflow.listTaskStages?.(task.id).find((entry) => entry.id === task.current_stage_id) ?? null) : null);
  }
  const dispatch = oldestWaitingDispatch(chosen.reason, dispatches);
  const safeChosen = {
    ...chosen,
    title: redactor.text(chosen.title),
    projectName: redactor.text(chosen.projectName),
    detail: { "zh-CN": redactor.text(chosen.detail["zh-CN"]), en: redactor.text(chosen.detail.en) },
  };
  const waiting = waitingActor(currentRun, stage, dispatch, redactor);
  if (stage) stage = { ...stage, name: redactor.text(stage.name) };
  return {
    task,
    chosen: safeChosen,
    currentRun,
    dispatches,
    upstreams,
    rejectRisk,
    stage,
    waitingActor: waiting,
    cycleKey: chosen.cycleKey,
    pendingBrief,
  };
}

export function buildInbox(
  store: FolioStore,
  language?: FolioLanguage,
  options?: { includeTranslations?: boolean },
): InboxItemDto[] {
  const includeTranslations = options?.includeTranslations !== false;
  const redactor = readRedactor(store);
  let items: InboxItemDto[];
  if (store.inbox) {
    const activeTasks = store.inbox.listActiveTasksForInbox();
    if (activeTasks.length === 0) return [];
    const ctx = createInboxBatchContext(store, activeTasks);
    const evaluatedItems: Array<EvaluatedTaskInbox & { task: InboxTaskRow }> = [];
    for (const task of activeTasks) {
      const evaluated = evaluateTaskInboxWithLookup(store, task, ctx.lookup, redactor, false);
      if (evaluated) evaluatedItems.push({ ...evaluated, task });
    }
    if (evaluatedItems.length === 0) return [];
    preloadInboxEnrichment(
      store,
      ctx,
      evaluatedItems.map((evaluated) => {
        const dispatch = oldestWaitingDispatch(evaluated.chosen.reason, evaluated.dispatches);
        return {
          task: evaluated.task,
          reason: evaluated.chosen.reason,
          run: evaluated.currentRun,
          pendingBrief: evaluated.pendingBrief,
          activityKinds: neededActivityKinds(
            evaluated.chosen.reason,
            evaluated.currentRun,
            dispatch,
            evaluated.pendingBrief?.updated_at ?? null,
          ),
          checkDeliveredFinal: evaluated.chosen.reason === "awaiting_review",
        };
      }),
    );
    items = evaluatedItems.map((evaluated) =>
      enrich(store, evaluated, ctx.lookup, language, includeTranslations, redactor),
    );
  } else {
    const lookup = createSingleRowLookup(store);
    items = [];
    for (const task of store.tasks.listTasks({})) {
      const evaluated = evaluateTaskInboxWithLookup(store, task, lookup, redactor, false, true);
      if (evaluated) {
        items.push(enrich(store, evaluated, lookup, language, includeTranslations, redactor));
      }
    }
  }
  return items.sort((a, b) => RANK[a.reason] - RANK[b.reason]
    || TASK_PRIORITY_RANK[b.priority] - TASK_PRIORITY_RANK[a.priority]
    || Number(b.rejectRisk.parked) - Number(a.rejectRisk.parked)
    || b.blockedDependentsCount - a.blockedDependentsCount
    || RISK_RANK[b.rejectRisk.level] - RISK_RANK[a.rejectRisk.level]
    || b.rejectRisk.count - a.rejectRisk.count
    || timeOrLast(a.waitingSince) - timeOrLast(b.waitingSince)
    || compareId(a.taskId, b.taskId));
}

function neededActivityKinds(
  reason: InboxReason,
  run: InboxRunRow | null,
  dispatch: InboxDispatchRow | null,
  pendingBriefUpdatedAt: string | null,
): string[] {
  switch (reason) {
    case "paseo_unreachable":
    case "stage_timeout":
    case "stage_wait_blocked":
    case "upstream_closed":
    case "workflow_failed":
      return [];
    case "permission":
      return dispatch ? [] : ["permission"];
    case "needs_check":
      return dispatch ? [] : [UNRECONCILED_SPAWN_KIND];
    case "execution_error":
      return ["execution_error"];
    case "runtime_interrupted":
      return ["runtime_interrupted", "runtime_interrupted_resume_failed"];
    case "awaiting_delivery":
      return ["awaiting_delivery", "paseo_runtime_collected"];
    case "blocked":
      return ["human_blocked"];
    case "awaiting_review":
      if (pendingBriefUpdatedAt) return [];
      if (run?.auto_reject_parked === 1) return ["auto_reject_limited"];
      return ["awaiting_review", "stage_delivered"];
  }
}

function enrich(
  store: FolioStore,
  evaluated: EvaluatedTaskInbox,
  lookup: InboxReadLookup,
  language: FolioLanguage | undefined,
  includeTranslations: boolean, redactor: ReadRedactor,
): InboxItemDto {
  const { task, chosen, currentRun: run, dispatches, upstreams, rejectRisk, pendingBrief } = evaluated;
  const stages = lookup.getActiveTaskStages(task.id);
  const current = stages.find((stage) => stage.id === task.current_stage_id) ?? null;
  const unstaged = !task.template_id && stages.length === 0 && !run;
  const dispatch = oldestWaitingDispatch(chosen.reason, dispatches);
  const deliveredFinal = chosen.reason === "awaiting_review"
    && stages.at(-1)?.status === "delivered"
    && lookup.isDeliveredFinalAcceptance(task, stages);
  const briefSummary = pendingBrief
    ? redactBriefSummary(presentBriefSummary(store, pendingBrief, lookup.getBriefSummaryPrefetch(pendingBrief)), redactor)
    : null;
  const detail = deliveredFinal
    ? { "zh-CN": "最后阶段已交付，等待人工验收。", en: "The final stage has been delivered and awaits human acceptance." }
    : chosen.detail;
  return {
    taskId: chosen.taskId,
    title: chosen.title,
    projectName: chosen.projectName,
    status: chosen.status,
    priority: isTaskPriority(task.priority) ? task.priority : "none",
    reason: chosen.reason,
    ...(chosen.timeout ? { timeout: chosen.timeout } : {}),
    updatedAt: chosen.updatedAt,
    detail: language === undefined ? detail["zh-CN"] : detail[language],
    ...(language === undefined || !includeTranslations ? {} : { detailByLanguage: detail }),
    stageKind: current?.kind ?? null,
    stageName: current?.name != null ? redactor.text(current.name) : null,
    currentStageId: task.current_stage_id,
    currentRunId: task.current_run_id,
    briefSummary,
    workflowState: task.workflow_state,
    waitingSince: waitingStart(lookup, task, chosen.reason, run, current, dispatch, upstreams, unstaged, dispatches, pendingBrief?.updated_at ?? null),
    ...blockedImpact(lookup, task.id, redactor),
    rejectRisk,
    waitingActor: waitingActor(run, current, dispatch, redactor),
  };
}

function waitingStart(
  lookup: InboxReadLookup, task: InboxTaskLike, reason: InboxReason, run: InboxRunRow | null, stage: InboxStageRow | null,
  dispatch: InboxDispatchRow | null, upstreams: InboxTaskLike[], unstaged: boolean, dispatches: InboxDispatchRow[],
  pendingBriefUpdatedAt: string | null = null,
): string {
  const activityAt = (kinds: string[], since?: string) => {
    const floor = since ? Date.parse(since) : -Infinity;
    let latest: string | undefined;
    let latestMs = -Infinity;
    for (const row of lookup.getActivityTimes(task.id)) {
      if (!kinds.includes(row.kind)) continue;
      const time = Date.parse(row.created_at);
      if (time >= floor && time > latestMs) {
        latest = row.created_at;
        latestMs = time;
      }
    }
    return latest;
  };
  const runUpdate = run?.updated_at ?? task.updated_at;
  switch (reason) {
    case "paseo_unreachable": return run?.paseo_unreachable_at ?? runUpdate;
    case "stage_timeout": return run?.timeout_escalated_at ?? runUpdate;
    case "stage_wait_blocked": return lookup.getActiveStageWait(task.id)?.updated_at ?? task.updated_at;
    case "upstream_closed": {
      let earliest = task.updated_at;
      let earliestMs = Infinity;
      for (const { closed_at } of upstreams) {
        const time = timeOrLast(closed_at);
        if (closed_at && time < earliestMs) {
          earliest = closed_at;
          earliestMs = time;
        }
      }
      return earliest;
    }
    case "permission": return dispatch?.updated_at ?? activityAt(["permission"], run?.started_at) ?? runUpdate;
    case "needs_check": {
      const parsed = run?.resource_resume_json ? parseResourceResumeJson(run.resource_resume_json) : { ok: true as const, resume: null };
      const resumeUnknownAt = parsed.ok && parsed.resume?.phase === "unknown"
        ? (parsed.resume.unknownSince ?? parsed.resume.updatedAt)
        : null;
      return dispatch?.updated_at ?? resumeUnknownAt ?? activityAt([UNRECONCILED_SPAWN_KIND], run?.started_at) ?? run?.started_at ?? runUpdate;
    }
    case "workflow_failed": return run?.finished_at ?? runUpdate;
    case "execution_error": return activityAt(["execution_error"], run?.started_at) ?? runUpdate;
    case "runtime_interrupted": return activityAt(["runtime_interrupted", "runtime_interrupted_resume_failed"], run?.started_at) ?? runUpdate;
    case "awaiting_delivery": return activityAt(["awaiting_delivery", "paseo_runtime_collected"], run?.started_at) ?? runUpdate;
    case "blocked": return activityAt(["human_blocked"]) ?? task.updated_at;
    case "awaiting_review": {
      if (pendingBriefUpdatedAt) return pendingBriefUpdatedAt;
      if (run?.auto_reject_parked === 1) return activityAt(["auto_reject_limited"], run.started_at) ?? runUpdate;
      if (run?.status === "waiting_human" && (stage?.kind ?? run.kind) === "human_only") return run.started_at ?? runUpdate;
      if (!unstaged) return activityAt(["awaiting_review", "stage_delivered"], run?.started_at) ?? run?.finished_at ?? task.updated_at;
      let latest = task.updated_at;
      let latestMs = -Infinity;
      for (const row of dispatches) {
        if (row.state !== "turn_finished") continue;
        const time = Date.parse(row.updated_at);
        if (time > latestMs) {
          latest = row.updated_at;
          latestMs = time;
        }
      }
      return latest;
    }
  }
}

function oldestWaitingDispatch(reason: InboxReason, dispatches: InboxDispatchRow[]): InboxDispatchRow | null {
  if (reason !== "permission" && reason !== "needs_check") return null;
  let first: InboxDispatchRow | null = null;
  for (const row of dispatches) {
    const matches = reason === "permission" ? row.state === "permission"
      : row.state === "unknown" || row.state === "timeout" || row.state === "error";
    if (matches && (!first || (timeOrLast(row.updated_at) - timeOrLast(first.updated_at) || compareId(row.id, first.id)) < 0)) first = row;
  }
  return first;
}

function waitingActor(
  run: InboxRunRow | null, stage: InboxStageRow | null, dispatch: InboxDispatchRow | null, redactor: ReadRedactor,
): InboxWaitingActorDto {
  if (dispatch) return { kind: "dispatch_agent", label: redactor.text(dispatch.agent_title).trim() || null };
  const kind = stage?.kind ?? run?.kind;
  const agentTitle = kind === "agent" && run?.paseo_agent_title?.trim() ? run.paseo_agent_title : null;
  const label = redactor.text(agentTitle ?? stage?.name ?? "").trim() || null;
  return { kind: kind === "human_only" ? "human_stage" : kind === "agent" ? "stage_agent" : "system", label };
}

function getRejectRisk(task: InboxTaskLike, run: InboxRunRow | null): InboxRejectRiskDto {
  const count = task.auto_reject_count;
  const softLimit = task.max_rejects;
  const hardLimit = rejectHardLimit(softLimit);
  const parked = run?.auto_reject_parked === 1;
  const level = parked || (hardLimit > 0 && count >= hardLimit) ? "hard_limit"
    : softLimit > 0 && count >= softLimit ? "soft_limit" : "none";
  return { count, softLimit, hardLimit, parked, level };
}

function blockedImpact(lookup: InboxReadLookup, taskId: string, redactor: ReadRedactor): Pick<InboxItemDto, "blockedDependentsCount" | "blockedDependents"> {
  const targets = new Map<string, { task: InboxTaskLike; unlockStageId: string | null }>();
  for (const link of lookup.getOutgoingBlockLinks(taskId)) {
    if (link.source_task_id !== taskId || link.relation !== "blocks" || targets.has(link.target_task_id) || lookup.isBlockSatisfied(link)) continue;
    const task = lookup.getTask(link.target_task_id);
    if (!task || task.status === "done" || isTaskClosed(task)) continue;
    targets.set(task.id, { task, unlockStageId: link.unlock_stage_id });
  }
  const blockedDependents = [...targets.values()]
    .sort((a, b) => timeOrLast(a.task.created_at) - timeOrLast(b.task.created_at) || compareId(a.task.id, b.task.id))
    .slice(0, 3)
    .map(({ task, unlockStageId }) => ({
      taskId: task.id,
      title: redactor.text(task.title),
      unlockStageName: redactor.nullable(unlockStageId ? lookup.getTaskStage(unlockStageId)?.name ?? null : null),
    }));
  return { blockedDependentsCount: targets.size, blockedDependents };
}

function timeOrLast(iso: string | null): number {
  const time = iso ? Date.parse(iso) : NaN;
  return Number.isNaN(time) ? Infinity : time;
}

function compareId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function stageWaitBlockedDetail(conditions: readonly StageWaitConditionDto[]): LocalizedDetail {
  const uniqueTitles = (items: readonly StageWaitConditionDto[]) => [...new Set(items.map((c) => c.targetTitle))];
  const zhQuote = (titles: readonly string[]) => titles.map((title) => `「${title}」`).join("、");
  const enQuote = (titles: readonly string[]) => titles.map((title) => `“${title}”`).join(", ");
  const groups = {
    target_done: uniqueTitles(conditions.filter((c) => c.blockedReason === "target_done")),
    target_closed: uniqueTitles(conditions.filter((c) => c.blockedReason === "target_closed")),
    target_deleted: uniqueTitles(conditions.filter((c) => c.blockedReason === "target_deleted")),
    stage_missing: uniqueTitles(conditions.filter((c) => c.blockedReason === "stage_missing")),
    unknown: uniqueTitles(conditions.filter((c) => !c.blockedReason)),
  };
  const zhParts: string[] = [];
  const enParts: string[] = [];
  if (groups.target_done.length > 0) {
    const plural = groups.target_done.length > 1;
    zhParts.push(`目标 ${zhQuote(groups.target_done)} 已完成，等待的「任务关闭」不会再发生`);
    enParts.push(`target${plural ? "s" : ""} ${enQuote(groups.target_done)} already completed, so task.closed will not occur`);
  }
  if (groups.target_closed.length > 0) {
    const plural = groups.target_closed.length > 1;
    zhParts.push(`目标 ${zhQuote(groups.target_closed)} 已关闭，等待条件不会再满足`);
    enParts.push(`target${plural ? "s" : ""} ${enQuote(groups.target_closed)} ${plural ? "were" : "was"} closed, so the wait condition can no longer be satisfied`);
  }
  if (groups.target_deleted.length > 0) {
    const plural = groups.target_deleted.length > 1;
    zhParts.push(`目标 ${zhQuote(groups.target_deleted)} 已删除`);
    enParts.push(`target${plural ? "s" : ""} ${enQuote(groups.target_deleted)} ${plural ? "were" : "was"} deleted`);
  }
  if (groups.stage_missing.length > 0) {
    zhParts.push(`目标 ${zhQuote(groups.stage_missing)} 的目标阶段已移除或不存在`);
    enParts.push(`the target stage for ${enQuote(groups.stage_missing)} was removed or is gone`);
  }
  if (groups.unknown.length > 0) {
    zhParts.push(`目标 ${zhQuote(groups.unknown)} 已关闭、删除或目标阶段不存在`);
    enParts.push(`targets ${enQuote(groups.unknown)} were closed, deleted, or the stage is gone`);
  }
  return {
    "zh-CN": `阶段等待的${zhParts.join("；")}。这次等待不会完成。`,
    en: `Stage-wait ${enParts.join("; ")}. This wait will not finish.`,
  };
}

function item(
  task: { id: string; title: string; project_name?: string; status: TaskStatus; updated_at: string },
  reason: InboxReason,
  detail: LocalizedDetail,
  cycleKey: string,
): InboxCore {
  return {
    taskId: task.id,
    title: task.title,
    projectName: task.project_name ?? "",
    status: task.status,
    reason,
    detail,
    updatedAt: task.updated_at,
    cycleKey,
  };
}