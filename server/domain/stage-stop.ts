import { isUnreconciledRun } from "../store/stage-runs.js";
import type { RuntimeInterruptedInfo, StageStopReasonDto } from "@shared/dto/workflow.js";
import type { FolioStore } from "../store/index.js";
import type { TaskStageRow } from "../store/workflow.js";
import type { StageRunRow } from "../store/stage-runs.js";
import type { TaskRow } from "../store/tasks.js";
import type { ActivityRow } from "../store/collaboration.js";

import { sameEndpoint } from "./ports/paseo-helpers.js";
import { redactSensitiveText } from "../redact.js";
import { parseRuntimeInterrupted, runtimeInterruptedText } from "./runtime-interrupted.js";

const PERMISSION_FALLBACK = "需要人在 Paseo 里处理权限。";

type PermissionText = { title: string | null; description: string | null; name: string | null };

type ObservationFacts = {
  status: string | null;
  attentionReason: string | null;
  permissions: PermissionText[];
};

type StopRun = {
  kind: string;
  status: string;
  error: string | null;
  lastMessage: string | null;
  collected: boolean;
  unreachable: boolean;
  unreconciled: boolean;
  autoRejectParked: boolean;
  startedAt: string;
  interrupted: RuntimeInterruptedInfo | null;
};

const CLOSED_WORKFLOW: Record<string, true> = {
  closed: true,
  completed: true,
  failed: true,
  idle: true,
  waiting_dependencies: true,
  waiting_slot: true,
  waiting_timer: true,
};

export function readStageStopReason(store: FolioStore, task: TaskRow, stage: TaskStageRow | null, run: StageRunRow | null, secrets: readonly string[] = []): StageStopReasonDto | null {
  const activity = store.collaboration.listActivity(task.id);
  const reason = deriveStageStopReason({
    taskStatus: task.status,
    workflowState: task.workflow_state,
    stageKind: stage?.kind ?? null,
    stageStatus: stage?.status ?? null,
    run: run && run.id === task.current_run_id ? stopRun(run) : null,
    observation: run ? readObservation(store, run) : null,
    resumedAt: activity.find((row) => row.kind === "stage_resumed")?.created_at ?? null,
    permissionActivity: activity.filter((row) => row.kind === "permission"),
  });
  if (!reason) return null;
  const interruption = reason.interruption
    ? { ...reason.interruption, detail: reason.interruption.detail == null ? null : redactSensitiveText(reason.interruption.detail, secrets) }
    : null;
  return {
    ...reason,
    text: reason.text == null ? null : redactSensitiveText(reason.text, secrets),
    message: reason.message == null ? null : redactSensitiveText(reason.message, secrets),
    ...(interruption ? { interruption } : {}),
  };
}

function deriveStageStopReason(input: {
  taskStatus: string;
  workflowState: string;
  stageKind: string | null;
  stageStatus: string | null;
  run: StopRun | null;
  observation: ObservationFacts | null;
  resumedAt: string | null;
  permissionActivity: Array<Pick<ActivityRow, "body" | "created_at">>;
}): StageStopReasonDto | null {
  const { run, workflowState } = input;
  if (!run || input.taskStatus === "closed" || input.taskStatus === "done" || CLOSED_WORKFLOW[workflowState]) return null;
  if (input.stageKind !== "agent" || run.kind !== "agent") return null;
  if (run.unreachable || run.unreconciled || run.autoRejectParked || run.status === "starting") return null;
  if (input.stageStatus === "delivered" && workflowState === "waiting_human") return null;
  const permissions = input.observation?.permissions ?? [];
  if (run.status === "running" && workflowState === "running" && permissions.length === 0) return null;

  if (run.status === "running" && (workflowState === "blocked" || permissions.length > 0)) {
    const recorded = permissionLines(permissions) ?? permissionActivityText(input);
    return { kind: "permission", text: recorded, message: null, collected: false };
  }

  const parked = workflowState === "awaiting_delivery"
    || (run.status === "waiting_human" && workflowState === "waiting_human");
  if (!parked) return null;
  const error = run.error?.trim() ? run.error : null;
  const message = run.lastMessage?.trim() ? run.lastMessage : null;
  if (error) return { kind: "execution_error", text: error, message, collected: run.collected };
  if (run.interrupted) {
    return { kind: "runtime_interrupted", text: runtimeInterruptedText(run.interrupted), message, collected: run.collected, interruption: run.interrupted };
  }
  if (run.collected) return { kind: "runtime_collected", text: message, message: null, collected: true };
  const finished = input.observation?.status === "idle" && input.observation.attentionReason === "finished";
  if (message || finished) return { kind: "turn_finished", text: message, message: null, collected: false };
  return { kind: "unrecorded", text: null, message: null, collected: false };
}

function stopRun(run: StageRunRow): StopRun {
  return {
    kind: run.kind,
    status: run.status,
    error: run.error,
    lastMessage: run.last_message,
    collected: run.paseo_runtime_collected === 1,
    unreachable: Boolean(run.paseo_unreachable_at),
    unreconciled: isUnreconciledRun(run),
    autoRejectParked: run.auto_reject_parked === 1,
    startedAt: run.started_at,
    interrupted: parseRuntimeInterrupted(run.runtime_interrupted_json),
  };
}

function readObservation(store: FolioStore, run: StageRunRow): ObservationFacts | null {
  if (!run.connection_id || !run.paseo_agent_id) return null;
  if (!sameEndpoint(run, store.connections.getConnection(run.connection_id))) return null;
  const row = store.connections.getObservation(run.connection_id, run.paseo_agent_id);
  if (!row) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.payload_json);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const status = "status" in parsed && typeof parsed.status === "string" ? parsed.status : null;
  const attentionReason = "attentionReason" in parsed && typeof parsed.attentionReason === "string" ? parsed.attentionReason : null;
  const rawPermissions = "pendingPermissions" in parsed ? parsed.pendingPermissions : null;
  const permissions: PermissionText[] = [];
  if (Array.isArray(rawPermissions)) {
    for (const item of rawPermissions) {
      if (!item || typeof item !== "object") continue;
      permissions.push({
        title: "title" in item && typeof item.title === "string" ? item.title : null,
        description: "description" in item && typeof item.description === "string" ? item.description : null,
        name: "name" in item && typeof item.name === "string" ? item.name : null,
      });
    }
  }
  return { status, attentionReason, permissions };
}

function permissionLines(permissions: PermissionText[]): string | null {
  const lines = permissions.map((item) => item.title?.trim() || item.description?.trim() || item.name?.trim() || "").filter(Boolean);
  return lines.length ? lines.join("\n") : null;
}

function permissionActivityText(input: {
  workflowState: string;
  run: { unreachable: boolean; startedAt: string } | null;
  resumedAt: string | null;
  permissionActivity: Array<Pick<ActivityRow, "body" | "created_at">>;
}): string | null {
  if (input.workflowState !== "blocked" || !input.run || input.run.unreachable) return null;
  const cutoff = input.resumedAt && input.resumedAt > input.run.startedAt ? input.resumedAt : input.run.startedAt;
  const match = input.permissionActivity.find((row) => row.created_at >= cutoff && row.body.trim() && row.body !== PERMISSION_FALLBACK);
  return match?.body ?? null;
}
