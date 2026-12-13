import { SDK_PIN } from "@shared/types.js";

export type ExplainedError = { code: string; message: string; hint: string };

export function scrubSensitive(value: string): string {
  return value
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/folio_run_[A-Za-z0-9_-]+/g, "[redacted]")
    .replace(/\bdesk_[A-Za-z0-9_-]+/g, "[redacted]")
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1[redacted]@")
    .replace(/((?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|\S+)/gi, "$1[redacted]");
}

export function scrubExplained(error: ExplainedError, secret?: string | Array<string | undefined>): ExplainedError {
  const secrets = (Array.isArray(secret) ? secret : [secret]).filter((item): item is string => Boolean(item));
  const clean = (value: string) => secrets.reduce((text, item) => text.split(item).join("[redacted]"), scrubSensitive(value));
  return { ...error, message: clean(error.message), hint: clean(error.hint) };
}

export function readExplained(error: unknown): ExplainedError | null {
  if (!error || typeof error !== "object" || !("explained" in error)) return null;
  const explained = error.explained;
  if (!explained || typeof explained !== "object") return null;
  if (!("code" in explained) || !("message" in explained) || typeof explained.code !== "string" || typeof explained.message !== "string") {
    return null;
  }
  const hint = "hint" in explained && typeof explained.hint === "string" ? explained.hint : "";
  return { code: explained.code, message: explained.message, hint };
}

export function explainConnectError(error: unknown): ExplainedError {
  const raw = error instanceof Error ? error.message : String(error);
  const lower = raw.toLowerCase();
  if (lower.includes("public key") || lower.includes("invalid key")) {
    return {
      code: "relay_key_invalid",
      message: "配对钥匙无法使用。",
      hint: "请重新从那台设备复制完整配对链接。钥匙只留在服务器上，不会回显。",
    };
  }
  if (
    lower.includes("relay") ||
    lower.includes("e2ee") ||
    lower.includes("daemonpublickey") ||
    lower.includes("handshake")
  ) {
    return {
      code: "relay_failed",
      message: "中继没有接通。",
      hint: "确认那台设备已经启用 relay，并且粘贴的是完整配对链接。链接相当于钥匙，只留在服务器上，不会回显。直连仍然只接受本机环回地址。",
    };
  }
  if (lower.includes("econnrefused") || lower.includes("connect econnrefused") || lower.includes("connection refused")) {
    return {
      code: "daemon_unreachable",
      message: "连不上这个地址。",
      hint: "ws://127.0.0.1:6767/ws 只是官方文档里的建议值，不一定是你本机的配置。先确认 Paseo 守护进程已启动，再把端点改成它实际监听的 WebSocket，路径以 /ws 结尾。",
    };
  }
  if (
    lower.includes("401") ||
    lower.includes("unauthorized") ||
    lower.includes("authentication") ||
    lower.includes("password") ||
    lower.includes("auth failed")
  ) {
    return {
      code: "auth_rejected",
      message: "守护进程拒绝了认证。",
      hint: "密码只保存在服务器的 secrets 文件里，不会回到浏览器或日志。请核对密码，或确认这个端点是否需要密码。",
    };
  }
  if (lower.includes("update the host") || lower.includes("update the paseo host") || lower.includes("unsupported")) {
    return {
      code: "daemon_capability",
      message: "守护进程缺少当前 SDK 需要的能力。",
      hint: `本应用按 @getpaseo/client@${SDK_PIN} 的公开接口编写。请升级本机 Paseo 后再试。原始信息：${clip(raw)}`,
    };
  }
  if (lower.includes("timeout") || lower.includes("timed out")) {
    return {
      code: "connect_timeout",
      message: "连接超时。",
      hint: "端点没有在时限内完成握手。请确认地址、端口和 /ws 路径。超时不是取消，也不是任务完成。",
    };
  }
  return {
    code: "connect_failed",
    message: "连接失败。",
    hint: clip(raw) || "没有更多细节。请核对端点后重试。",
  };
}

export function isUnknownDelivery(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: string }).code;
  const outcome = (error as { outcome?: string }).outcome;
  return code === "DAEMON_CONNECTION_LOST" || outcome === "unknown";
}

export function commandFailureKind(error: unknown): "not_sent" | "unknown" | "rejected" {
  const detail = error && typeof error === "object" ? error as { name?: string; code?: string; outcome?: string } : {};
  const message = error instanceof Error ? error.message : "";
  // A daemon rejection is a reply, even if its own operation timed out.
  if (detail.name === "DaemonRpcError") return "rejected";
  // The SDK sets outcome=unknown only after a submitted request loses its connection.
  if (detail.outcome === "unknown") return "unknown";
  if (detail.code === "not_live" || detail.code === "DAEMON_NOT_CONNECTED" || /没有发送|^Transport not connected$/i.test(message)) return "not_sent";
  if (detail.code === "unknown" || detail.code === "DAEMON_REQUEST_TIMEOUT" || isUnknownDelivery(error)
    || /^Transport (?:closed|error)\b/i.test(message)) return "unknown";
  return "rejected";
}

export function isCapabilityError(error: unknown): boolean {
  const raw = error instanceof Error ? error.message : String(error);
  const lower = raw.toLowerCase();
  return lower.includes("update the host") || lower.includes("update the paseo host") || lower.includes("unsupported");
}

function clip(value: string): string {
  return value.replace(/\s+/g, " ").slice(0, 400);
}

export function isScheduleCapabilityFailure(error: unknown): boolean {
  if (isCapabilityError(error)) return true;
  if (isScheduleProtocolMismatch(error)) return true;
  const name = error instanceof Error ? error.name : "";
  if (name === "ZodError") return true;
  const raw = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  const lower = raw.toLowerCase();
  return (
    lower.includes("unknown message") ||
    lower.includes("unrecognized") ||
    lower.includes("not support") ||
    lower.includes("unsupported") ||
    lower.includes("schema mismatch") ||
    lower.includes("invalid_union") ||
    lower.includes("invalid_type") ||
    lower.includes("unrecognized_keys") ||
    lower.includes("invalid enum") ||
    lower.includes("capability") ||
    lower.includes("method not found") ||
    lower.includes("unknown type")
  );
}

export function isScheduleProtocolMismatch(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const code = "code" in current && typeof current.code === "string" ? current.code : "";
    const name = current instanceof Error ? current.name : "";
    const message = current instanceof Error ? current.message : "";
    if (name === "DaemonProtocolError" || code === "invalid_response" || message.includes("Response validation failed")) return true;
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
}

export function isScheduleTimeout(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = "code" in error && typeof error.code === "string" ? error.code : "";
  if (code === "schedule_list_timeout") return false;
  if (code === "schedule_timeout") return true;
  const name = error instanceof Error ? error.name : "";
  if (name === "PingTimeoutError" || name === "TimeoutError") return true;
  const message = error instanceof Error ? error.message : String(error);
  const lower = message.toLowerCase();
  return lower.includes("timed out") || lower.includes("timeout");
}

export function explainScheduleError(error: unknown): ExplainedError {
  if (isScheduleProtocolMismatch(error)) {
    const raw = error instanceof Error ? error.message : String(error);
    return {
      code: "schedule_unsupported",
      message: "该宿主机版本暂不支持定时任务或返回了不兼容的协议格式。",
      hint: `本应用按 @getpaseo/client@${SDK_PIN} 校验 schedule 响应。守护进程返回了无法通过该协议的报文。原始信息：${clip(raw)}`,
    };
  }
  const base = explainConnectError(error);
  if (base.code !== "daemon_capability" && !isScheduleCapabilityFailure(error)) return base;
  const raw = error instanceof Error ? error.message : String(error);
  return {
    code: "daemon_capability",
    message: "该宿主机版本暂不支持定时任务或该字段。",
    hint: `本应用按 @getpaseo/client@${SDK_PIN} 调用 schedule RPC。0.15.x 等旧守护进程可能没有这些接口或字段。原始信息：${clip(raw)}`,
  };
}
