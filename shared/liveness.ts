import type { FolioLanguage } from "./dto/common.js";
import type { NormalizedAgent } from "./dto/connection.js";

export type ConnectionPhase =
  | "idle"
  | "connecting"
  | "connected"
  | "disconnected"
  | "disposed"
  | "error";

export type SubscriptionPhase = "none" | "healthy" | "restoring" | "error";

export type SnapshotFreshness = "none" | "live" | "stale";

export type ExecutionKind =
  | "none"
  | "running"
  | "idle"
  | "finished_turn"
  | "permission"
  | "error"
  | "closed"
  | "initializing"
  | "unconfirmed"
  | "unknown";

export function isAgentWaitingOnWork(
  agent: Pick<NormalizedAgent, "status" | "resumable" | "waitingOn">,
): boolean {
  return (agent.status === "idle" || (agent.status === "closed" && agent.resumable !== false))
    && (agent.waitingOn ?? 0) > 0;
}

export function classifyExecution(
  agent: NormalizedAgent,
): Exclude<ExecutionKind, "none" | "unconfirmed"> {
  if (agent.pendingPermissions.length > 0 || agent.attentionReason === "permission") {
    return "permission";
  }
  if (agent.status === "error" || agent.attentionReason === "error") return "error";
  if (isAgentWaitingOnWork(agent)) return "running";
  if (agent.status === "closed") return "closed";
  if (agent.status === "initializing") return "initializing";
  if (agent.status === "running" || agent.activeTurn) return "running";
  if (agent.status === "idle" && agent.attentionReason === "finished") return "finished_turn";
  if (agent.status === "unknown") return "unknown";
  return "idle";
}

export function deriveLiveness(input: {
  connection: ConnectionPhase;
  subscription: SubscriptionPhase;
  everObserved: boolean;
  agent?: NormalizedAgent | null;
  language?: FolioLanguage;
}): { snapshot: SnapshotFreshness; execution: ExecutionKind; label: string } {
  const en = input.language === "en";
  const live = input.connection === "connected" && input.subscription === "healthy";
  if (!input.everObserved || !input.agent) {
    return {
      snapshot: "none",
      execution: "none",
      label: live
        ? (en ? "Connected; no sessions in directory yet" : "已连接，目录里还没有会话")
        : (en ? "No snapshot yet" : "还没有快照"),
    };
  }
  const raw = classifyExecution(input.agent);
  if (!live) {
    const execution = raw === "running" || raw === "initializing" ? "unconfirmed" : raw;
    return {
      snapshot: "stale",
      execution,
      label:
        execution === "unconfirmed"
          ? (en ? "Snapshot is stale; execution status cannot be confirmed" : "快照已过期，执行是否还在无法确认")
          : (en
            ? `Last snapshot: ${executionLabel(raw, "en")}. Connection is not a live heartbeat`
            : `上次快照：${executionLabel(raw, "zh-CN")}。连接不是实时心跳`),
    };
  }
  return { snapshot: "live", execution: raw, label: executionLabel(raw, input.language) };
}

function executionLabel(kind: ExecutionKind, language?: FolioLanguage): string {
  const en = language === "en";
  switch (kind) {
    case "none":
      return en ? "No snapshot" : "没有快照";
    case "running":
      return en ? "Running" : "正在执行";
    case "idle":
      return en ? "Idle" : "空闲";
    case "finished_turn":
      return en ? "Turn finished; waiting for review" : "回合已结束，等人处理";
    case "permission":
      return en ? "Waiting for permission handling in Paseo" : "等待在 Paseo 里处理权限";
    case "error":
      return en ? "Execution error" : "执行错误";
    case "closed":
      return en ? "Session closed" : "会话已关闭";
    case "initializing":
      return en ? "Starting" : "正在启动";
    case "unconfirmed":
      return en ? "Execution unconfirmed" : "执行未确认";
    case "unknown":
      return en ? "Unknown status" : "状态无法识别";
  }
}
