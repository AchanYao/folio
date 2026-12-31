import type { CommentNotificationResult } from "@shared/dto/collaboration.js";
import { capabilitiesForDriver } from "@shared/dto/execution-driver.js";
import {
  stageChatMessageId,
  type ChatBinding,
  type ChatDelivery,
  type StageChatSendResponse,
} from "@shared/dto/stage-chat.js";
import { httpError, type HttpError } from "../errors.js";
import { redactSensitiveText } from "../redact.js";
import type { FolioStore } from "../store/index.js";
import type { StageRunRow } from "../store/stage-runs.js";
import type { TaskRow } from "../store/tasks.js";
import type { TaskStageRow } from "../store/workflow.js";
import { ChatNotSent, type ChatSessionHandle, type ChatUploadedFileRef, type StageChatPaseoPort } from "./ports/paseo.js";
import { sameEndpoint } from "./ports/paseo-helpers.js";
import { isTaskClosed } from "./task-closure.js";
import type { WorkflowEngine } from "./workflow/engine.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ADMITTED_RUN_STATUSES = new Set<StageRunRow["status"]>(["running", "awaiting_delivery", "waiting_human"]);

export type StageChatDeps = {
  store: FolioStore;
  bridge: StageChatPaseoPort;
  engine: WorkflowEngine;
};

export type StageChatTarget = ChatBinding & {
  runId: string;
  stageId: string;
};

export type AdmittedStageChat = {
  task: TaskRow;
  stage: TaskStageRow;
  run: StageRunRow;
  target: StageChatTarget;
  binding: ChatBinding;
  chatSession: ChatSessionHandle;
};

export type AdmissionFailureReason =
  | "unsupported_driver"
  | "task_closed"
  | "run_changed"
  | "agent_unavailable"
  | "endpoint_changed"
  | "archiving"
  | "resume_pending"
  | "offline"
  | "queue_unsupported";

type AdmissionCheck<T> = { ok: true; value: T } | { ok: false; reason: AdmissionFailureReason };

export function normalizeStageChatClientMessageId(value: unknown): string {
  if (typeof value !== "string") throw httpError(400, "bad_field", "stage_chat.client_message_id_invalid");
  const trimmed = value.trim().toLowerCase();
  if (!UUID_RE.test(trimmed)) throw httpError(400, "bad_field", "stage_chat.client_message_id_invalid");
  return trimmed;
}


export function httpErrorForAdmissionFailure(reason: AdmissionFailureReason): HttpError {
  switch (reason) {
    case "unsupported_driver": return httpError(400, "unsupported_driver_capability", "stage_chat.unsupported_driver");
    case "task_closed":
    case "run_changed": return httpError(409, "stage_chat.run_changed", "stage_chat.run_changed");
    case "endpoint_changed": return httpError(409, "stage_chat.endpoint_changed", "stage_chat.endpoint_changed");
    case "archiving": return httpError(409, "stage_chat.archiving", "stage_chat.archiving");
    case "resume_pending": return httpError(409, "stage_chat.resume_pending", "stage_chat.resume_pending");
    case "offline": return httpError(409, "stage_chat.offline", "stage_chat.offline");
    case "queue_unsupported": return httpError(409, "stage_chat.queue_unsupported", "stage_chat.queue_unsupported");
    case "agent_unavailable": return httpError(409, "stage_chat.agent_unavailable", "stage_chat.agent_unavailable");
  }
}

export function skippedForAdmissionFailure(reason: AdmissionFailureReason): Extract<CommentNotificationResult, { status: "skipped" }> {
  switch (reason) {
    case "unsupported_driver":
    case "queue_unsupported": return { status: "skipped", reason: "driver_unsupported" };
    case "task_closed":
    case "run_changed": return { status: "skipped", reason: "target_changed" };
    case "endpoint_changed": return { status: "skipped", reason: "endpoint_changed" };
    case "archiving": return { status: "skipped", reason: "archiving" };
    case "resume_pending": return { status: "skipped", reason: "resume_pending" };
    case "offline": return { status: "skipped", reason: "offline" };
    case "agent_unavailable": return { status: "skipped", reason: "no_agent" };
  }
}

export function admitStageChatRun(
  deps: StageChatDeps,
  task: TaskRow,
  expectedRunId: string,
  options?: { requireQueue?: boolean },
): AdmissionCheck<AdmittedStageChat> {
  if (isTaskClosed(task)) return { ok: false, reason: "task_closed" };
  if (task.current_run_id !== expectedRunId) return { ok: false, reason: "run_changed" };
  const run = deps.store.runs.getStageRun(expectedRunId);
  if (!run || run.task_id !== task.id || run.kind !== "agent" || !ADMITTED_RUN_STATUSES.has(run.status) || run.auto_reject_parked === 1) {
    return { ok: false, reason: "run_changed" };
  }
  const driverType = run.driver_type ?? "paseo";
  if (driverType !== "paseo" || !capabilitiesForDriver(driverType).interactiveChat) {
    return { ok: false, reason: "unsupported_driver" };
  }
  const stage = deps.store.workflow.getTaskStage(run.task_stage_id);
  if (!stage || stage.task_id !== task.id || stage.archived_at !== null) {
    return { ok: false, reason: "run_changed" };
  }
  if (!run.connection_id || !run.paseo_agent_id) return { ok: false, reason: "agent_unavailable" };
  const connection = deps.store.connections.getConnection(run.connection_id);
  if (!sameEndpoint(run, connection)) return { ok: false, reason: "endpoint_changed" };
  if (deps.engine.hasPendingAgentArchive(run.id)) return { ok: false, reason: "archiving" };
  if (deps.store.resources.hasResumeIntentForAgent(connection.id, connection.endpoint_generation, run.paseo_agent_id)) {
    return { ok: false, reason: "resume_pending" };
  }
  const chatSession = deps.bridge.captureChatSession(connection.id, connection.endpoint_generation);
  if (!chatSession || !chatSession.isValid()) return { ok: false, reason: "offline" };
  if (options?.requireQueue !== false && chatSession.supportsQueue() !== true) return { ok: false, reason: "queue_unsupported" };
  const binding: ChatBinding = {
    connectionId: connection.id,
    endpointGeneration: connection.endpoint_generation,
    agentId: run.paseo_agent_id,
  };
  return {
    ok: true,
    value: {
      task,
      stage,
      run,
      binding,
      target: { ...binding, runId: run.id, stageId: stage.id },
      chatSession,
    },
  };
}

export function recheckStageChatTarget(
  deps: Pick<StageChatDeps, "store" | "engine">,
  taskId: string,
  target: StageChatTarget,
  chatSession: ChatSessionHandle,
  options?: { requireQueue?: boolean },
): AdmissionCheck<{ task: TaskRow; run: StageRunRow }> {
  const task = deps.store.tasks.getTask(taskId);
  if (!task || isTaskClosed(task)) return { ok: false, reason: "task_closed" };
  if (task.current_run_id !== target.runId) return { ok: false, reason: "run_changed" };
  const run = deps.store.runs.getStageRun(target.runId);
  if (
    !run
    || run.task_id !== task.id
    || run.task_stage_id !== target.stageId
    || run.kind !== "agent"
    || !ADMITTED_RUN_STATUSES.has(run.status)
    || run.auto_reject_parked === 1
    || run.connection_id !== target.connectionId
    || (run.paseo_endpoint_generation ?? 0) !== target.endpointGeneration
    || run.paseo_agent_id !== target.agentId
  ) {
    return { ok: false, reason: "run_changed" };
  }
  const driverType = run.driver_type ?? "paseo";
  if (driverType !== "paseo" || !capabilitiesForDriver(driverType).interactiveChat) {
    return { ok: false, reason: "unsupported_driver" };
  }
  const connection = deps.store.connections.getConnection(target.connectionId);
  if (!sameEndpoint(run, connection)) return { ok: false, reason: "endpoint_changed" };
  if (deps.engine.hasPendingAgentArchive(run.id)) return { ok: false, reason: "archiving" };
  if (deps.store.resources.hasResumeIntentForAgent(target.connectionId, target.endpointGeneration, target.agentId)) {
    return { ok: false, reason: "resume_pending" };
  }
  if (!chatSession.isValid()) return { ok: false, reason: "offline" };
  if (options?.requireQueue !== false && chatSession.supportsQueue() !== true) return { ok: false, reason: "queue_unsupported" };
  return { ok: true, value: { task, run } };
}

type InspectResult =
  | { ok: true }
  | { ok: false; skipped: Extract<CommentNotificationResult, { status: "skipped" }>; httpStatus: HttpError };

export async function inspectAdmittedAgent(
  deps: Pick<StageChatDeps, "store">,
  taskId: string,
  target: StageChatTarget,
  chatSession: ChatSessionHandle,
  options?: { allowPendingPermissions?: boolean },
): Promise<InspectResult> {
  let agent;
  try {
    agent = await chatSession.inspectLive(target.agentId);
  } catch (error) {
    const conn = deps.store.connections.getConnection(target.connectionId);
    if (!conn || conn.endpoint_generation !== target.endpointGeneration) {
      return { ok: false, skipped: { status: "skipped", reason: "endpoint_changed" }, httpStatus: httpError(409, "stage_chat.endpoint_changed", "stage_chat.endpoint_changed") };
    }
    if (error instanceof ChatNotSent) {
      return { ok: false, skipped: { status: "skipped", reason: "offline" }, httpStatus: httpError(409, "stage_chat.offline", "stage_chat.offline") };
    }
    return { ok: false, skipped: { status: "skipped", reason: "inspection_failed" }, httpStatus: httpError(409, "stage_chat.offline", "stage_chat.offline") };
  }
  if (!agent) return { ok: false, skipped: { status: "skipped", reason: "agent_missing" }, httpStatus: httpError(409, "stage_chat.agent_unavailable", "stage_chat.agent_unavailable") };
  if (agent.archivedAt != null) return { ok: false, skipped: { status: "skipped", reason: "archived" }, httpStatus: httpError(409, "stage_chat.agent_unavailable", "stage_chat.agent_unavailable") };
  if (!options?.allowPendingPermissions && agent.pendingPermissions.length > 0) {
    return { ok: false, skipped: { status: "skipped", reason: "permissions" }, httpStatus: httpError(409, "stage_chat.permission_pending", "stage_chat.permission_pending") };
  }
  if (agent.status === "closed" && agent.resumable === false) return { ok: false, skipped: { status: "skipped", reason: "agent_closed" }, httpStatus: httpError(409, "stage_chat.agent_unavailable", "stage_chat.agent_unavailable") };
  if (agent.status === "unknown") return { ok: false, skipped: { status: "skipped", reason: "agent_unknown" }, httpStatus: httpError(409, "stage_chat.agent_unavailable", "stage_chat.agent_unavailable") };
  const taskLabel = agent.labels?.["folio.task_id"]?.trim();
  if (agent.id !== target.agentId || (taskLabel && taskLabel !== taskId)) {
    return { ok: false, skipped: { status: "skipped", reason: "agent_mismatch" }, httpStatus: httpError(409, "stage_chat.agent_unavailable", "stage_chat.agent_unavailable") };
  }
  return { ok: true };
}

export async function sendDirectStageChat(
  deps: StageChatDeps,
  task: TaskRow,
  expectedRunId: string,
  messageText: string,
  clientMessageId: string,
  options?: {
    activeTurnBehavior?: "queue" | "steer";
    attachments?: ChatUploadedFileRef[];
    resolveAttachments?: (connectionId: string, endpointGeneration: number) => ChatUploadedFileRef[];
  },
): Promise<{ status: 200 | 202; body: StageChatSendResponse }> {
  const behavior: "queue" | "steer" = options?.activeTurnBehavior === "steer" ? "steer" : "queue";
  const admitted = admitStageChatRun(deps, task, expectedRunId, { requireQueue: behavior === "queue" });
  if (!admitted.ok) throw httpErrorForAdmissionFailure(admitted.reason);
  const { target, binding, chatSession } = admitted.value;
  // B2: Resolve upload receipts strictly AFTER admitStageChatRun succeeds, scoped to admitted (connectionId, endpointGeneration).
  const resolvedAttachments = options?.resolveAttachments
    ? options.resolveAttachments(binding.connectionId, binding.endpointGeneration)
    : options?.attachments;
  const messageId = stageChatMessageId(target.runId, clientMessageId);
  const delivery: ChatDelivery = { ...binding, messageId };

  const inspected = await inspectAdmittedAgent(deps, task.id, target, chatSession);
  const rechecked = recheckStageChatTarget(deps, task.id, target, chatSession, { requireQueue: behavior === "queue" });
  if (!rechecked.ok) throw httpErrorForAdmissionFailure(rechecked.reason);
  if (!inspected.ok) throw inspected.httpStatus;

  const redacted = redactSensitiveText(messageText, deps.bridge.knownSecrets());
  try {
    if (chatSession.sendTurn && (behavior === "steer" || (resolvedAttachments?.length ?? 0) > 0)) {
      await chatSession.sendTurn(binding.agentId, redacted, {
        messageId,
        activeTurnBehavior: behavior,
        ...(resolvedAttachments?.length ? { attachments: resolvedAttachments } : {}),
      });
    } else {
      await chatSession.sendQueued(binding.agentId, redacted, messageId);
    }
    return { status: 200, body: { status: "accepted_queued", ...delivery } };
  } catch (error) {
    const preSend = error instanceof ChatNotSent ? error.code : null;
    if (preSend === "queue_unsupported") throw httpError(409, "stage_chat.queue_unsupported", "stage_chat.queue_unsupported");
    if (preSend === "not_live") {
      const conn = deps.store.connections.getConnection(binding.connectionId);
      throw (!conn || conn.endpoint_generation !== binding.endpointGeneration)
        ? httpError(409, "stage_chat.endpoint_changed", "stage_chat.endpoint_changed")
        : httpError(409, "stage_chat.offline", "stage_chat.offline");
    }
    // Once handle.send() is invoked, any error without proof of pre-send rejection is unknown.
    return { status: 202, body: { status: "unknown", reason: "unconfirmed", ...delivery } };
  }
}
