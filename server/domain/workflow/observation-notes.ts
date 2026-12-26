import type { NormalizedAgent } from "@shared/dto/connection.js";
import type { RuntimeInterruptedInfo } from "@shared/dto/workflow.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import { MAX_INTERRUPTED_RESUMES } from "../runtime-interrupted.js";
import { parseHistory } from "./model-switch-state.js";

export type AgentNote = {
  turnId: string | null;
  updatedAt: string;
  lastError: string;
  status: string;
  permissions: number;
  permissionIds: string;
  waitingOn: number;
  generation: number;
  candidateIndex: number;
  consumedError: string | null;
};

export type TurnBaseline = {
  turnId: string | null;
  updatedAt: string;
  lastError: string | null;
  switchCount: number;
};

export function verifyingFingerprint(agent: NormalizedAgent): string {
  const permissionIds = agent.pendingPermissions.map((permission) => permission.id).join(",");
  return `${agent.status}\0${agent.waitingOn ?? 0}\0${agent.activeTurn?.turnId ?? ""}\0${permissionIds}\0${agent.lastError ?? ""}`;
}

export function nextAgentNote(
  prev: AgentNote | undefined,
  agent: NormalizedAgent,
  candidateIndex: number,
  generation: number,
): AgentNote | null {
  const lastError = agent.lastError ?? "";
  const turnId = agent.activeTurn?.turnId ?? null;
  const waitingOn = agent.waitingOn ?? 0;
  const permissionIds = agent.pendingPermissions.map((permission) => permission.id).join(",");
  if (prev && agent.updatedAt < prev.updatedAt) return null;
  if (prev?.consumedError && lastError === prev.consumedError && agent.updatedAt <= prev.updatedAt && candidateIndex !== prev.candidateIndex) {
    return null;
  }
  if (
    prev
    && prev.generation === generation
    && agent.updatedAt === prev.updatedAt
    && lastError === prev.lastError
    && agent.status === prev.status
    && agent.pendingPermissions.length === prev.permissions
    && permissionIds === prev.permissionIds
    && waitingOn === prev.waitingOn
    && turnId === prev.turnId
  ) {
    return null;
  }
  return {
    turnId,
    updatedAt: agent.updatedAt,
    lastError,
    status: agent.status,
    permissions: agent.pendingPermissions.length,
    permissionIds,
    waitingOn,
    generation,
    candidateIndex,
    consumedError: prev?.consumedError ?? null,
  };
}

export function consumeAgentErrorNote(
  prev: AgentNote | undefined,
  error: string,
  candidateIndex: number,
  stamp: string,
): AgentNote {
  return {
    turnId: prev?.turnId ?? null,
    updatedAt: prev?.updatedAt ?? stamp,
    lastError: error,
    status: prev?.status ?? "error",
    permissions: prev?.permissions ?? 0,
    permissionIds: prev?.permissionIds ?? "",
    waitingOn: prev?.waitingOn ?? 0,
    generation: prev?.generation ?? 0,
    candidateIndex,
    consumedError: error,
  };
}

export function directoryTerminalKey(agent: NormalizedAgent | undefined): string | null {
  if (!agent) return "missing";
  if (agent.archivedAt) return `archived:${agent.archivedAt}`;
  if (agent.status !== "closed") return null;
  if (agent.resumable === false) return "not_resumable";
  const perms = agent.pendingPermissions.map((permission) => permission.id).join(",");
  if (perms) return `closed:permission:${perms}`;
  return (agent.waitingOn ?? 0) > 0 ? "closed:waiting" : "closed";
}

export function recoveryOutcomeText(agent: NormalizedAgent, waitingOnWork: boolean): string {
  if (agent.pendingPermissions.length > 0) return "原代理正在等待权限。";
  if (agent.status === "error") return "原代理报告执行报错。";
  if (waitingOnWork) return "原代理正在等待子代理或后台任务完成，继续保持运行。";
  if (agent.status === "closed") return "原代理进程已回收，持久会话仍可继续。";
  if (agent.status === "idle") return "原代理已停止，等待交付。";
  return "继续跟踪原代理。";
}

export function isQuotaFailureCurrent(baseline: TurnBaseline | undefined, run: StageRunRow, agent: NormalizedAgent): boolean {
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

export function buildInterruptedAlert(
  run: StageRunRow,
  cause: "unsafe_tool" | "unverified_timeline",
  toolName: string | null,
  detail: string | null,
  at: string,
): RuntimeInterruptedInfo {
  return {
    cause,
    toolName,
    detail,
    attempts: run.interrupted_resume_count ?? 0,
    maxAttempts: MAX_INTERRUPTED_RESUMES,
    at,
  };
}
