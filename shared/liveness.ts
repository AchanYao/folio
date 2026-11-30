import type { NormalizedAgent } from "./types.js";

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

export function classifyExecution(
  agent: NormalizedAgent,
): Exclude<ExecutionKind, "none" | "unconfirmed"> {
  if (agent.pendingPermissions.length > 0 || agent.attentionReason === "permission") {
    return "permission";
  }
  if (agent.status === "error" || agent.attentionReason === "error") return "error";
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
}): { snapshot: SnapshotFreshness; execution: ExecutionKind; label: string } {
  const live = input.connection === "connected" && input.subscription === "healthy";
  if (!input.everObserved || !input.agent) {
    return {
      snapshot: "none",
      execution: "none",
      label: live ? "已连接，目录里还没有会话" : "还没有快照",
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
          ? "快照已过期，执行是否还在无法确认"
          : `上次快照：${executionLabel(raw)}。连接不是实时心跳`,
    };
  }
  return { snapshot: "live", execution: raw, label: executionLabel(raw) };
}

export function executionLabel(kind: ExecutionKind): string {
  switch (kind) {
    case "none":
      return "没有快照";
    case "running":
      return "正在执行";
    case "idle":
      return "空闲";
    case "finished_turn":
      return "回合已结束，等人处理";
    case "permission":
      return "等待在 Paseo 里处理权限";
    case "error":
      return "执行错误";
    case "closed":
      return "会话已关闭";
    case "initializing":
      return "正在启动";
    case "unconfirmed":
      return "执行未确认";
    case "unknown":
      return "状态无法识别";
  }
}

export function connectionLabel(phase: ConnectionPhase): string {
  switch (phase) {
    case "idle":
      return "未连接";
    case "connecting":
      return "正在连接";
    case "connected":
      return "已连接";
    case "disconnected":
      return "已断开";
    case "disposed":
      return "已关闭";
    case "error":
      return "连接失败";
  }
}
